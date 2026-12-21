import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CalendarDate, Contract, Decimal, IntentType, Quote, Money } from "../src/index.ts";
import {
  ACCOUNT,
  ACCOUNT_B,
  AS_OF,
  NVDA_JUL_CALL_100,
  NVDA_JUL_CALL_110,
  NVDA_JUL_PUT_100,
  equityInstrument,
  optionInstrument,
  transaction,
} from "./fixtures.ts";
import { assertMoney, bookFrom, noUnmatched } from "./helpers.ts";

describe("rule 1 STO then BTC short-option close", () => {
  it("closes an option that was written when it is bought back for the same count", () => {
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
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
    ]);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.intents.length, 1);
    const intent = snapshot.intents[0];
    assert.ok(intent);
    assert.equal(intent.type, IntentType.ShortOption);
    assert.equal(intent.state, "closed");
    assert.equal(intent.closeReason, "full-match");
    assert.equal(intent.campaignId, null);
    assert.equal(intent.accountKey, ACCOUNT);
    assert.ok(intent.realizedPnl);
    assertMoney(intent.realizedPnl.gross, "110");
    assertMoney(intent.realizedPnl.fees, "1.3");
    assertMoney(intent.realizedPnl.net, "108.7");
    assertMoney(snapshot.realizedPnl().net, "108.7");
    assert.equal(snapshot.unmatched.length, 0);
    assert.equal(snapshot.campaigns.length, 0);
  });
});

describe("rule 2 BTO then STC long-option close", () => {
  it("closes an option that was bought when it is sold for the same count", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 2, price: 2, positionEffect: "OPENING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 3.5, positionEffect: "CLOSING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
    ]);
    const snapshot = book.derive(AS_OF);
    const intent = snapshot.intents[0];
    assert.ok(intent);
    assert.equal(intent.type, IntentType.LongOption);
    assert.equal(intent.state, "closed");
    assert.ok(intent.realizedPnl);
    assertMoney(intent.realizedPnl.gross, "300");
    assertMoney(intent.realizedPnl.fees, "1.3");
    assertMoney(intent.realizedPnl.net, "298.7");
  });
});

describe("rule 3 stock buy then sell of exactly one lot", () => {
  it("closes stock that was bought when it is sold for the same count", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 10, price: 100, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: equityInstrument("AMZN"), amount: -10, price: 110, positionEffect: "CLOSING" }],
      }),
    ]);
    const snapshot = book.derive(AS_OF);
    const intent = snapshot.intents[0];
    assert.ok(intent);
    assert.equal(intent.type, IntentType.LongStock);
    assert.equal(intent.state, "closed");
    assert.equal(intent.lots.length, 0);
    assert.ok(intent.realizedPnl);
    assertMoney(intent.realizedPnl.gross, "100");
    assertMoney(intent.realizedPnl.fees, "0");
    assertMoney(intent.realizedPnl.net, "100");
  });

  it("keeps a specific lot on an open long-stock intent", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 10, price: 100, positionEffect: "OPENING" }],
      }),
    ]).derive(AS_OF);
    const intent = snapshot.intents[0];
    assert.ok(intent);
    assert.equal(intent.lots.length, 1);
    assert.equal(intent.lots[0]?.shares.toString(), "10");
    assertMoney(intent.lots[0].pricePaid, "100");
  });
});

describe("rule 4 assignment and worthless expiration", () => {
  it("closes a short option that expires worthless", () => {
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
        time: "2026-07-18T02:00:00Z",
        description: "REMOVAL OF OPTION DUE TO EXPIRATION",
        type: "RECEIVE_AND_DELIVER",
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" }],
      }),
    ]);
    const snapshot = book.derive("2026-07-18T12:00:00Z");
    const intent = snapshot.intents[0];
    assert.ok(intent?.realizedPnl);
    assert.equal(intent.state, "closed");
    assert.equal(intent.closeReason, "worthless-expiration");
    assertMoney(intent.realizedPnl.gross, "150");
    assertMoney(intent.realizedPnl.fees, "0.65");
    assertMoney(intent.realizedPnl.net, "149.35");
    assert.equal(snapshot.unmatched.length, 0);
  });

  it("closes a short put by assignment and opens long stock at the strike", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_PUT_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 PUT",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_PUT_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: 100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ]).derive("2026-06-21T15:00:00Z");
    const option = snapshot.intents.find((intent) => intent.type === "short-option");
    const stock = snapshot.intents.find((intent) => intent.type === "long-stock");
    assert.equal(option?.state, "closed");
    assert.equal(option?.closeReason, "assignment");
    assert.equal(stock?.state, "open");
    assert.equal(stock?.openQuantity.toString(), "100");
    assert.equal(stock?.lots.length, 1);
    assertMoney(stock?.lots[0]?.pricePaid ?? Money.usd("0"), "100");
    assert.ok(option?.realizedPnl);
    assertMoney(option.realizedPnl.gross, "150");
    assert.equal(snapshot.campaigns.length, 0);
    assert.equal(snapshot.unmatched.length, 0);
  });

  it("closes a short call by assignment and auto-closes one matching long-stock lot", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("NVDA"), amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 CALL",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: -100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ]).derive("2026-06-21T15:00:00Z");
    const option = snapshot.intents.find((intent) => intent.type === "short-option");
    const stock = snapshot.intents.find((intent) => intent.type === "long-stock");
    assert.equal(option?.state, "closed");
    assert.equal(stock?.state, "closed");
    assert.ok(stock?.realizedPnl);
    assertMoney(stock.realizedPnl.gross, "1000");
    assert.equal(snapshot.unmatched.length, 0);
  });
});

describe("identity and isolation", () => {
  it("matches two option fills with different broker symbols when the contract terms match", () => {
    const terms = NVDA_JUL_CALL_100;
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{
          instrument: optionInstrument({ ...terms, symbol: "NVDA  260717C00100000" }),
          amount: -1,
          price: 1.5,
          positionEffect: "OPENING",
        }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{
          instrument: optionInstrument({ ...terms, symbol: "NVDA260717C100" }),
          amount: 1,
          price: 0.4,
          positionEffect: "CLOSING",
        }],
      }),
    ]);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "closed");
  });

  it("does not close a contract with a fill on a different strike", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_110), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.equal(snapshot.unmatchedOf("close-with-no-open").length, 1);
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("puts multiplier in Contract.key so 100 and 10 are different instruments", () => {
    const a = Contract.of({
      underlying: "NVDA",
      right: "call",
      expiration: CalendarDate.parse("2026-07-17"),
      strike: Decimal.parse("100"),
      multiplier: 100n,
    });
    const b = Contract.of({
      underlying: "NVDA",
      right: "call",
      expiration: a.expiration,
      strike: a.strike,
      multiplier: 10n,
    });
    assert.equal(a.key().endsWith(":100"), true);
    assert.equal(b.key().endsWith(":10"), true);
    assert.notEqual(a.key(), b.key());
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument({ ...NVDA_JUL_CALL_100, multiplier: 100 }), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument({ ...NVDA_JUL_CALL_100, multiplier: 10 }), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.equal(snapshot.unmatchedOf("close-with-no-open").length, 1);
  });

  it("treats the same contract in two accounts as two positions", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        accountNumber: ACCOUNT,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        accountNumber: ACCOUNT_B,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.equal(snapshot.intents[0]?.accountKey, ACCOUNT);
    assert.equal(snapshot.unmatchedOf("close-with-no-open").length, 1);
    assert.equal(snapshot.unmatched[0]?.accountKey, ACCOUNT_B);
  });

  it("closes two sequential one-to-one cycles on the same contract", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T16:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T17:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.5, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    assert.equal(snapshot.intents.length, 2);
    assert.equal(snapshot.intents.every((intent) => intent.state === "closed"), true);
    noUnmatched(snapshot, "scale-in");
  });

  it("marks an open short option at the bid/ask midpoint the caller supplies", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
    ]);
    const intent = book.derive(AS_OF).intents[0];
    assert.ok(intent);
    const quote = new Quote(intent.instrument.key(), Money.usd("0.20"), Money.usd("0.40"));
    const mark = intent.mark(quote);
    assert.ok(mark);
    assertMoney(mark, "120");
    assert.equal(intent.mark(null), null);
  });
});
