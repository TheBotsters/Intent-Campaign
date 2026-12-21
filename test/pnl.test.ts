import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Money, Quote } from "../src/index.ts";
import {
  AS_OF,
  DECLARED_AT,
  NVDA_JUL_CALL_100,
  NVDA_JUL_CALL_110,
  optionInstrument,
  transaction,
} from "./fixtures.ts";
import { assertMoney, bookFrom } from "./helpers.ts";

describe("realized P&L", () => {
  it("does not put opening fees on an open intent into realized P&L", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        description: "SOLD -1 NVDA CALL",
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
        fees: [
          { feeType: "COMMISSION", cost: -0.65 },
          { feeType: "OPT_REG_FEE", cost: -0.02 },
        ],
      }),
    ]);
    const snapshot = book.derive(AS_OF);
    const intent = snapshot.intents[0];
    assert.ok(intent);
    assert.equal(intent.state, "open");
    assert.equal(intent.realizedPnl, null);
    assertMoney(intent.accruedFees, "0.67");
    assert.ok(snapshot.realizedPnl().isZero());
    assertMoney(snapshot.realizedPnl().gross, "0");
    assertMoney(snapshot.realizedPnl().fees, "0");
    assertMoney(snapshot.realizedPnl().net, "0");
  });

  it("realizes those opening fees, with the closing fees, only when the intent closes", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-02T14:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
    ]);
    const closed = book.derive("2026-06-02T15:00:00Z").intents[0];
    assert.ok(closed?.realizedPnl);
    assertMoney(closed.realizedPnl.fees, "1.3");
    assertMoney(closed.realizedPnl.net, "108.7");
  });

  it("sums a campaign from closed members only and keeps gross and fees separate", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 20,
        legs: [
          { instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.4, positionEffect: "CLOSING" },
          { instrument: optionInstrument(NVDA_JUL_CALL_110), amount: -1, price: 2, positionEffect: "OPENING" },
        ],
        fees: [{ feeType: "COMMISSION", cost: -1.3 }],
      }),
    ]);
    const before = book.derive(AS_OF);
    book.declareRoll({
      intentIds: before.intents.map((intent) => intent.id),
      declaredAt: DECLARED_AT,
    });
    const joined = book.derive(AS_OF);
    assert.equal(joined.campaigns.length, 1);
    const campaign = joined.campaigns[0];
    assert.ok(campaign);
    assertMoney(campaign.realizedPnl().gross, "110");
    assertMoney(campaign.realizedPnl().fees, "1.3");
    assertMoney(campaign.realizedPnl().net, "108.7");
    const openMember = campaign.members.find((intent) => intent.state === "open");
    assert.ok(openMember);
    assert.equal(openMember.realizedPnl, null);
    assertMoney(openMember.accruedFees, "0.65");
    const unrealized = campaign.unrealized((intent) =>
      intent.id === openMember.id
        ? new Quote(intent.instrument.key(), Money.usd("1.50"), Money.usd("1.50"))
        : null,
    );
    const mark = unrealized.byIntentId.get(openMember.id);
    assert.ok(mark);
    assertMoney(mark, "50");
    assert.ok(unrealized.total?.eq(mark));
    const blank = campaign.unrealized(() => null);
    assert.equal(blank.total, null);
  });
});
