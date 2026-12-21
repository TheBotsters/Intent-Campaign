import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Decimal, DomainError, Money, Order, Quote } from "../src/index.ts";
import {
  ACCOUNT,
  ACCOUNT_B,
  AS_OF,
  DECLARED_AT,
  NVDA_JUL_CALL_100,
  NVDA_JUL_PUT_100,
  equityInstrument,
  optionInstrument,
  transaction,
} from "./fixtures.ts";
import { assertMoney, bookFrom, fillId } from "./helpers.ts";

const openLeg = {
  instrument: optionInstrument(NVDA_JUL_CALL_100),
  amount: -1,
  price: 1.5,
  positionEffect: "OPENING" as const,
};

const closeLeg = {
  instrument: optionInstrument(NVDA_JUL_CALL_100),
  amount: 1,
  price: 0.4,
  positionEffect: "CLOSING" as const,
};

describe("section 9 failure modes", () => {
  it("Quote missing", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [openLeg],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
    ]);
    const withQuote = book.derive(AS_OF);
    const intent = withQuote.intents[0];
    assert.ok(intent);
    assert.equal(intent.state, "open");
    assert.equal(intent.mark(null), null);
    const marked = intent.mark(new Quote(intent.instrument.key(), Money.usd("0.20"), Money.usd("0.40")));
    assert.ok(marked);
    assertMoney(marked, "120");
    assert.equal(intent.state, "open");
    assert.equal(intent.realizedPnl, null);
    assert.ok(withQuote.realizedPnl().isZero());
    assertMoney(intent.accruedFees, "0.65");

    const closedBook = bookFrom([
      transaction({ activityId: 1, time: "2026-06-01T14:00:00Z", orderId: 10, legs: [openLeg] }),
      transaction({ activityId: 2, time: "2026-06-01T15:00:00Z", orderId: 11, legs: [closeLeg] }),
    ]);
    const closed = closedBook.derive(AS_OF).intents[0];
    assert.ok(closed?.realizedPnl);
    const netBefore = closed.realizedPnl.net.toString();
    assert.equal(closed.mark(null), null);
    assert.equal(closed.realizedPnl.net.toString(), netBefore);
    assert.equal(closed.state, "closed");
  });

  it("Order status unknown", () => {
    const make = (status: string) => {
      const book = bookFrom(
        [
          transaction({ activityId: 1, time: "2026-06-01T14:00:00Z", orderId: 10, legs: [openLeg] }),
          transaction({ activityId: 2, time: "2026-06-01T15:00:00Z", orderId: 11, legs: [closeLeg] }),
        ],
        [new Order("11", status, null, null)],
      );
      const snapshot = book.derive(AS_OF);
      const intent = snapshot.intents[0];
      assert.ok(intent);
      return {
        state: intent.state,
        net: intent.realizedPnl?.net.toString() ?? null,
        unmatched: snapshot.unmatched.length,
        flagged: intent.flaggedMissingFill,
      };
    };
    assert.deepEqual(make("UNKNOWN"), make("FILLED"));
    const unknown = make("UNKNOWN");
    assert.equal(unknown.state, "closed");
    assert.equal(unknown.flagged, false);
    assert.equal(unknown.unmatched, 0);
    assert.equal(unknown.net, "110 USD");
  });

  it("Missing fill", () => {
    const closedOther = bookFrom([
      transaction({ activityId: 1, time: "2026-06-01T13:00:00Z", orderId: 8, legs: [openLeg] }),
      transaction({ activityId: 2, time: "2026-06-01T13:30:00Z", orderId: 9, legs: [closeLeg] }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ ...openLeg, amount: -1, price: 2 }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ ...closeLeg, amount: 1, price: 0.5 }],
      }),
    ]);
    const withShort = bookFrom(
      [
        transaction({ activityId: 1, time: "2026-06-01T13:00:00Z", orderId: 8, legs: [openLeg] }),
        transaction({ activityId: 2, time: "2026-06-01T13:30:00Z", orderId: 9, legs: [closeLeg] }),
        transaction({
          activityId: 3,
          time: "2026-06-01T14:00:00Z",
          orderId: 10,
          legs: [{ ...openLeg, amount: -1, price: 2 }],
        }),
        transaction({
          activityId: 4,
          time: "2026-06-01T15:00:00Z",
          orderId: 11,
          legs: [{ ...closeLeg, amount: 1, price: 0.5 }],
        }),
      ],
      [new Order("11", "FILLED", Decimal.parse("2"), null)],
    );
    const snapshot = withShort.derive(AS_OF);
    const first = snapshot.intents[0];
    const second = snapshot.intents[1];
    assert.ok(first);
    assert.ok(second);
    assert.equal(first.state, "closed");
    assert.ok(first.realizedPnl);
    assert.equal(first.flaggedMissingFill, false);
    assert.equal(second.state, "open");
    assert.equal(second.flaggedMissingFill, true);
    assert.equal(second.realizedPnl, null);
    assert.deepEqual(snapshot.missingFillOrderIds, ["11"]);
    assert.equal(closedOther.derive(AS_OF).intents[1]?.state, "closed");
  });

  it("Partial fill", () => {
    const openTen = transaction({
      activityId: 1,
      time: "2026-06-01T14:00:00Z",
      orderId: 10,
      legs: [{ ...openLeg, amount: -10, price: 1 }],
    });
    const partial = transaction({
      activityId: 2,
      time: "2026-06-01T15:00:00Z",
      orderId: 11,
      legs: [{ ...closeLeg, amount: 4, price: 0.4 }],
    });
    const working = bookFrom(
      [openTen, partial],
      [new Order("11", "WORKING", Decimal.parse("4"), null)],
    ).derive(AS_OF);
    assert.equal(working.unmatchedOf("partial-close").length, 1);
    assert.equal(working.intents[0]?.state, "open");
    assert.equal(working.intents[0]?.realizedPnl, null);
    assert.equal(working.intents[0]?.flaggedMissingFill, false);

    const missing = bookFrom(
      [openTen, partial],
      [new Order("11", "FILLED", Decimal.parse("10"), null)],
    ).derive(AS_OF);
    assert.equal(missing.intents[0]?.flaggedMissingFill, false);
    assert.equal(missing.unmatchedOf("partial-close").length, 1);
  });

  it("Fills on two accounts", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        accountNumber: ACCOUNT,
        legs: [openLeg],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        accountNumber: ACCOUNT_B,
        legs: [closeLeg],
      }),
    ]).derive(AS_OF);
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.accountKey, ACCOUNT);
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.equal(snapshot.unmatchedOf("close-with-no-open").length, 1);
    assert.equal(snapshot.unmatched[0]?.accountKey, ACCOUNT_B);
  });

  it("Assignment uncertain", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_PUT_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 PUT",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_PUT_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: 50, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ]).derive("2026-06-21T15:00:00Z");
    assert.ok(snapshot.unmatchedOf("assignment-conditions-failed").length >= 2);
    assert.equal(snapshot.intents.find((intent) => intent.type === "short-option")?.state, "open");
    assert.equal(snapshot.intents.some((intent) => intent.state === "closed"), false);
  });

  it("Expiration record unclear", () => {
    const snapshot = bookFrom([
      transaction({ activityId: 1, time: "2026-06-01T14:00:00Z", orderId: 10, legs: [openLeg] }),
      transaction({
        activityId: 2,
        time: "2026-07-18T02:00:00Z",
        description: "RECEIVE AND DELIVER",
        type: "RECEIVE_AND_DELIVER",
        legs: [{ ...openLeg, amount: 1, price: 0, positionEffect: "AUTOMATIC" }],
      }),
    ]).derive("2026-07-18T12:00:00Z");
    assert.equal(snapshot.unmatchedOf("expiration-unclear").length, 1);
    assert.equal(snapshot.intents[0]?.state, "open");
  });

  it("Manual match undone", () => {
    const book = bookFrom([
      transaction({ activityId: 1, time: "2026-06-01T14:00:00Z", orderId: 10, legs: [openLeg] }),
      transaction({ activityId: 2, time: "2026-06-01T15:00:00Z", orderId: 11, legs: [closeLeg] }),
    ]);
    const match = book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    assert.equal(book.derive(AS_OF).intents[0]?.state, "closed");
    book.undo(match.id);
    const undone = book.derive(AS_OF);
    assert.equal(undone.intents[0]?.state, "closed");
    assert.equal(undone.intents[0]?.closeReason, "full-match");
  });

  it("Subdivision undone", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ ...openLeg, amount: -10, price: 1 }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ ...closeLeg, amount: 4, price: 0.4 }],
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
    book.undo(sub.id);
    const undone = book.derive(AS_OF);
    assert.equal(book.storedDeclarations().length, 0);
    assert.equal(undone.intents[0]?.state, "open");
    assert.equal(undone.unmatchedOf("partial-close").length, 1);
  });

  it("Stock sale spans more than one lot", () => {
    const amznPut = optionInstrument({
      underlying: "AMZN",
      right: "PUT",
      expiration: "2026-07-17",
      strike: 100,
    });
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 10, price: 100, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: amznPut, amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 AMZN 07/17/2026 100.00 PUT",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: amznPut, amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("AMZN"), amount: 100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-21T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: equityInstrument("AMZN"), amount: -110, price: 120, positionEffect: "CLOSING" }],
      }),
    ]).derive("2026-06-21T16:00:00Z");
    assert.ok(snapshot.unmatchedOf("multi-lot-stock-sale").length >= 1);
  });

  it("Call assignment from more than one lot", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T13:00:00Z",
        orderId: 9,
        legs: [{ instrument: equityInstrument("NVDA"), amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T13:30:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_PUT_100), amount: -1, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-20T19:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 PUT",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_PUT_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: 100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
      transaction({
        activityId: 5,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 CALL",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: -100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ]).derive("2026-06-21T15:00:00Z");
    const call = snapshot.intents.find(
      (intent) => intent.type === "short-option" && intent.instrument.key().includes(":call:"),
    );
    assert.equal(call?.state, "closed");
    assert.ok(snapshot.unmatchedOf("call-assignment-shares-across-lots").length >= 1);
  });

  it("Long option exercised or expires", () => {
    const exercised = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-20T20:00:00Z",
        description: "EXERCISED 1 NVDA 07/17/2026 100.00 CALL",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: 100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ]).derive("2026-06-21T15:00:00Z");
    assert.ok(exercised.unmatchedOf("long-option-exercised").length >= 1);
    assert.equal(exercised.intents.find((intent) => intent.type === "long-option")?.state, "open");

    const expired = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-07-18T02:00:00Z",
        description: "EXPIRED WORTHLESS",
        type: "RECEIVE_AND_DELIVER",
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 0, positionEffect: "AUTOMATIC" }],
      }),
    ]).derive("2026-07-18T12:00:00Z");
    // Decision 2 (Dec 14 2026): a clear long-option expiration row closes the long intent at $0.
    assert.equal(expired.unmatchedOf("long-option-expired").length, 0);
    assert.equal(expired.unmatched.length, 0);
    assert.equal(expired.intents[0]?.state, "closed");
    assert.equal(expired.intents[0]?.closeReason, "worthless-expiration");
    assert.equal(expired.intents[0]?.realizedPnl?.gross.amount.toString(), "-200");
  });

  it("Unknown open or close effect", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "UNKNOWN" }],
      }),
    ]).derive(AS_OF);
    assert.equal(snapshot.unmatchedOf("unknown-effect").length, 1);
    assert.equal(snapshot.intents.length, 0);
  });

  it("Declaration conflict", () => {
    const book = bookFrom([
      transaction({ activityId: 1, time: "2026-06-01T14:00:00Z", orderId: 10, legs: [openLeg] }),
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
});
