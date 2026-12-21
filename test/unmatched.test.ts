import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AS_OF,
  NVDA_JUL_CALL_100,
  NVDA_JUL_CALL_110,
  NVDA_JUL_PUT_100,
  equityInstrument,
  optionInstrument,
  transaction,
} from "./fixtures.ts";
import { bookFrom, onlyUnmatched } from "./helpers.ts";

describe("unmatched reasons", () => {
  it("partial-close", () => {
    const snapshot = bookFrom([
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
    ]).derive(AS_OF);
    onlyUnmatched(snapshot, "partial-close");
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.equal(snapshot.intents[0]?.openQuantity.toString(), "10");
    assert.equal(snapshot.intents[0]?.realizedPnl, null);
  });

  it("sum-of-several", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    assert.ok(snapshot.unmatchedOf("sum-of-several").length >= 2);
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("scale-in", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 2, positionEffect: "OPENING" }],
      }),
    ]).derive(AS_OF);
    onlyUnmatched(snapshot, "scale-in");
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.openQuantity.toString(), "1");
  });

  it("over-close", () => {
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
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 2, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    onlyUnmatched(snapshot, "over-close");
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("close-with-no-open", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    onlyUnmatched(snapshot, "close-with-no-open");
    assert.equal(snapshot.intents.length, 0);
  });

  it("reversal", () => {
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
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 2, positionEffect: "OPENING" }],
      }),
    ]).derive(AS_OF);
    onlyUnmatched(snapshot, "reversal");
    assert.equal(snapshot.intents[0]?.type, "short-option");
    assert.equal(snapshot.intents[0]?.state, "open");
  });

  it("short-stock", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: -5, price: 200, positionEffect: "OPENING" }],
      }),
    ]).derive(AS_OF);
    onlyUnmatched(snapshot, "short-stock");
    assert.equal(snapshot.intents.length, 0);
  });

  it("unknown-effect", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "UNKNOWN" }],
      }),
    ]).derive(AS_OF);
    onlyUnmatched(snapshot, "unknown-effect");
    assert.equal(snapshot.intents.length, 0);
  });

  it("assignment-conditions-failed", () => {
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
    assert.ok(snapshot.unmatchedOf("assignment-conditions-failed").length >= 1);
    assert.equal(snapshot.intents.find((intent) => intent.type === "short-option")?.state, "open");
  });

  it("expiration-unclear", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-07-18T02:00:00Z",
        description: "RECEIVE AND DELIVER",
        type: "RECEIVE_AND_DELIVER",
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" }],
      }),
    ]).derive("2026-07-18T12:00:00Z");
    onlyUnmatched(snapshot, "expiration-unclear");
    assert.equal(snapshot.intents[0]?.state, "open");
  });

  it("long-option-exercised", () => {
    const snapshot = bookFrom([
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
    assert.ok(snapshot.unmatchedOf("long-option-exercised").length >= 1);
    assert.equal(snapshot.intents.find((intent) => intent.type === "long-option")?.state, "open");
  });

  it("a clear long-option expiration closes the long intent at $0 (decision 2); an unclear one is expiration-unclear", () => {
    const unclear = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 2, price: 2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-07-18T02:00:00Z",
        description: "EXPIRED WORTHLESS",
        type: "RECEIVE_AND_DELIVER",
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 0, positionEffect: "AUTOMATIC" }],
      }),
    ]).derive("2026-07-18T12:00:00Z");
    onlyUnmatched(unclear, "expiration-unclear");
    assert.equal(unclear.intents[0]?.state, "open");
  });

  it("long-option expiration row", () => {
    const snapshot = bookFrom([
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
    assert.equal(snapshot.unmatched.length, 0);
    assert.equal(snapshot.intents[0]?.state, "closed");
    assert.equal(snapshot.intents[0]?.realizedPnl?.net.amount.toString(), "-200");
    assert.equal(snapshot.intents[0]?.closedOn()?.toString(), "2026-07-17");
  });

  it("multi-lot-stock-sale", () => {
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
    assert.equal(snapshot.intents.filter((intent) => intent.type === "long-stock" && intent.state === "open").length, 2);
  });

  it("call-assignment-shares-across-lots", () => {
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

  it("missing-open", () => {
    const snapshot = bookFrom([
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
    assert.ok(snapshot.unmatchedOf("missing-open").length >= 1);
    assert.equal(snapshot.intents.length, 0);
  });

  it("unmatched-subdivision-part after a subdivision with no manual match", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1, positionEffect: "OPENING" }],
      }),
    ]);
    book.subdivide({
      fillId: "1:0",
      parts: [
        { id: "a", quantity: "4" },
        { id: "b", quantity: "6" },
      ],
      declaredAt: AS_OF,
    });
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.unmatchedOf("unmatched-subdivision-part").length, 2);
    assert.equal(snapshot.intents.length, 0);
  });
});

describe("rolls as separate orders stay independent", () => {
  it("does not infer a campaign from a close and an open on another contract", () => {
    const snapshot = bookFrom([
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
    ]).derive(AS_OF);
    assert.equal(snapshot.campaigns.length, 0);
    assert.equal(snapshot.intents.filter((intent) => intent.state === "closed").length, 1);
    assert.equal(snapshot.intents.filter((intent) => intent.state === "open").length, 1);
  });
});
