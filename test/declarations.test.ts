import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Decimal, DomainError, Money, Order, splitProRata } from "../src/index.ts";
import {
  ACCOUNT,
  ACCOUNT_B,
  AS_OF,
  DECLARED_AT,
  NVDA_JUL_CALL_100,
  NVDA_JUL_CALL_110,
  optionInstrument,
  transaction,
} from "./fixtures.ts";
import { assertMoney, bookFrom, fillId } from "./helpers.ts";

describe("subdivision declaration", () => {
  it("enters when parts sum to the fill and splits fees exactly", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1, positionEffect: "OPENING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
    ]);
    const declaration = book.subdivide({
      fillId: fillId(1),
      parts: [
        { id: "a", quantity: "4" },
        { id: "b", quantity: "6" },
      ],
      declaredAt: DECLARED_AT,
    });
    assert.equal(declaration.kind, "subdivision");
    const snapshot = book.derive(AS_OF);
    const parts = snapshot.unmatchedOf("unmatched-subdivision-part");
    assert.equal(parts.length, 2);
    const partFees = splitProRata(Money.usd("0.65"), [Decimal.parse("4"), Decimal.parse("6")]);
    assertMoney(partFees[0] ?? Money.usd("0"), "0.26");
    assertMoney(partFees[1] ?? Money.usd("0"), "0.39");
    assert.equal(
      partFees.reduce((sum, fee) => sum.add(fee), Money.usd("0")).toString(),
      "0.65 USD",
    );
  });

  it("rejects parts that do not sum to the fill quantity", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1, positionEffect: "OPENING" }],
      }),
    ]);
    assert.throws(
      () =>
        book.subdivide({
          fillId: fillId(1),
          parts: [
            { id: "a", quantity: "4" },
            { id: "b", quantity: "5" },
          ],
          declaredAt: DECLARED_AT,
        }),
      DomainError,
    );
    assert.equal(book.storedDeclarations().length, 0);
  });

  it("undo cascades to manual matches that name its parts", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 4, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]);
    const sub = book.subdivide({
      fillId: fillId(1),
      parts: [
        { id: "a", quantity: "4" },
        { id: "b", quantity: "6" },
      ],
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: "a" },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [{ fillId: fillId(1), partId: "b" }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const matched = book.derive(AS_OF);
    assert.equal(matched.intents.filter((intent) => intent.state === "closed").length, 1);
    assert.equal(matched.intents.filter((intent) => intent.state === "open").length, 1);
    book.undo(sub.id);
    const undone = book.derive(AS_OF);
    assert.equal(book.storedDeclarations().length, 0);
    assert.equal(undone.intents.length, 1);
    assert.equal(undone.intents[0]?.state, "open");
    assert.equal(undone.unmatchedOf("partial-close").length, 1);
  });
});

describe("manual match declaration", () => {
  it("enters a closed intent from named legs", () => {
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
    const declaration = book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    assert.equal(declaration.kind, "manual-match");
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.intents[0]?.state, "closed");
    assert.equal(snapshot.intents[0]?.closeReason, "manual-match");
    assert.ok(snapshot.intents[0]?.realizedPnl);
    assertMoney(snapshot.intents[0].realizedPnl.net, "108.7");
  });

  it("rejects a match that claims quantity another declaration already claims", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
    ]);
    book.manualMatch({
      legs: [{ fillId: fillId(1), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    assert.throws(
      () =>
        book.manualMatch({
          legs: [{ fillId: fillId(1), partId: null }],
          target: { kind: "open-intent" },
          declaredAt: DECLARED_AT,
        }),
      DomainError,
    );
    assert.equal(book.storedDeclarations().length, 1);
  });

  it("rejects claiming a whole fill that has a subdivision", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1, positionEffect: "OPENING" }],
      }),
    ]);
    book.subdivide({
      fillId: fillId(1),
      parts: [
        { id: "a", quantity: "4" },
        { id: "b", quantity: "6" },
      ],
      declaredAt: DECLARED_AT,
    });
    assert.throws(
      () =>
        book.manualMatch({
          legs: [{ fillId: fillId(1), partId: null }],
          target: { kind: "open-intent" },
          declaredAt: DECLARED_AT,
        }),
      DomainError,
    );
  });

  it("rejects a match that crosses accounts", () => {
    const book = bookFrom([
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
    ]);
    assert.throws(
      () =>
        book.manualMatch({
          legs: [
            { fillId: fillId(1), partId: null },
            { fillId: fillId(2), partId: null },
          ],
          target: { kind: "closed-intent" },
          declaredAt: DECLARED_AT,
        }),
      DomainError,
    );
  });

  it("undo deletes the declaration and the book re-derives", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 4, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]);
    book.subdivide({
      fillId: fillId(1),
      parts: [
        { id: "a", quantity: "4" },
        { id: "b", quantity: "6" },
      ],
      declaredAt: DECLARED_AT,
    });
    const match = book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: "a" },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    assert.equal(book.derive(AS_OF).intents.filter((intent) => intent.state === "closed").length, 1);
    book.undo(match.id);
    const undone = book.derive(AS_OF);
    assert.equal(undone.intents.filter((intent) => intent.state === "closed").length, 0);
    assert.equal(undone.unmatchedOf("unmatched-subdivision-part").length, 2);
  });
});

describe("roll declaration", () => {
  it("joins intents into a campaign and undoes", () => {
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
    assert.equal(before.campaigns.length, 0);
    const ids = before.intents.map((intent) => intent.id);
    const roll = book.declareRoll({ intentIds: ids, declaredAt: DECLARED_AT });
    const joined = book.derive(AS_OF);
    assert.equal(joined.campaigns.length, 1);
    assert.equal(joined.campaigns[0]?.reason, "roll");
    assert.equal(joined.campaigns[0]?.members.length, 2);
    assertMoney(joined.campaigns[0].realizedPnl().net, "108.7");
    book.undo(roll.id);
    assert.equal(book.derive(AS_OF).campaigns.length, 0);
  });
});

describe("missing-fill acceptance", () => {
  it("clears the flag so the intent proceeds with the tape fills, and undo restores it", () => {
    const book = bookFrom(
      [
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
      ],
      [new Order("11", "FILLED", Decimal.parse("2"), null)],
    );
    const flagged = book.derive(AS_OF);
    assert.equal(flagged.intents[0]?.state, "open");
    assert.equal(flagged.intents[0]?.flaggedMissingFill, true);
    assert.equal(flagged.intents[0]?.realizedPnl, null);
    const intentId = flagged.intents[0]?.id;
    assert.ok(intentId);
    const acceptance = book.acceptMissingFill({
      orderId: "11",
      intentId,
      declaredAt: DECLARED_AT,
    });
    const accepted = book.derive(AS_OF);
    assert.equal(accepted.intents[0]?.state, "closed");
    assert.equal(accepted.intents[0]?.flaggedMissingFill, false);
    assert.ok(accepted.intents[0]?.realizedPnl);
    book.undo(acceptance.id);
    const restored = book.derive(AS_OF);
    assert.equal(restored.intents[0]?.state, "open");
    assert.equal(restored.intents[0]?.flaggedMissingFill, true);
    assert.equal(restored.intents[0]?.realizedPnl, null);
  });
});
