import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Decimal,
  DeclarationKind,
  DomainError,
  Fill,
  Instant,
  ManualMatchDeclaration,
  Money,
  Order,
  PositionBook,
  SubdivisionDeclaration,
  type LegRef,
  type ManualMatchTarget,
} from "../src/index.ts";
import {
  ACCOUNT,
  ACCOUNT_B,
  AS_OF,
  DECLARED_AT,
  NVDA_JUL_CALL_100,
  NVDA_JUL_CALL_110,
  NVDA_JUL_PUT_100,
  equityInstrument,
  flattenFills,
  optionInstrument,
  transaction,
  type TradeBatch,
} from "./fixtures.ts";
import {
  assertBookInvariants,
  assertMoney,
  bookFrom,
  fillId,
  type BookRow,
} from "./helpers.ts";

const AFTER = "2026-06-21T16:00:00Z";

function conserved(transactions: readonly BookRow[], book: PositionBook, asOf: string) {
  const fills = flattenFills(transactions);
  const snapshot = book.derive(asOf);
  const subdivisions = book.storedDeclarations().filter(
    (row): row is SubdivisionDeclaration => row.kind === DeclarationKind.Subdivision,
  );
  assertBookInvariants(fills, snapshot, subdivisions);
  return snapshot;
}

describe("rule 4 option side and share side are independent", () => {
  it("hand-matches call-assignment shares across two purchases in exactly one place", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T13:00:00Z",
        orderId: 1,
        legs: [{ instrument: equityInstrument("NVDA"), amount: 40, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T13:30:00Z",
        orderId: 2,
        legs: [{ instrument: equityInstrument("NVDA"), amount: 60, price: 95, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:00:00Z",
        orderId: 3,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 CALL",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: -100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
        { fillId: fillId(4, 1), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    const sale = fillId(4, 1);
    const holders = snapshot.intents.filter((intent) =>
      [...intent.openingLegs, ...intent.closingLegs].some((leg) => leg.fill.id === sale),
    );
    assert.equal(holders.length, 1);
    assert.equal(holders[0]?.state, "closed");
    assert.equal(holders[0]?.closeReason, "manual-match");
    assert.equal(snapshot.unmatched.some((row) => row.fillId === sale), false);
    const call = snapshot.intents.find((intent) => intent.type === "short-option");
    assert.equal(call?.state, "closed");
    assert.equal(call?.closeReason, "assignment");
    assert.equal(snapshot.unmatched.some((row) => row.fillId === fillId(4)), false);
  });

  it("closes the option when assignment shares are subdivided", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T13:00:00Z",
        orderId: 1,
        legs: [{ instrument: equityInstrument("NVDA"), amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:00:00Z",
        orderId: 3,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 CALL",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: -100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ];
    const book = bookFrom(transactions);
    book.subdivide({
      fillId: fillId(4, 1),
      parts: [
        { id: "a", quantity: "40" },
        { id: "b", quantity: "60" },
      ],
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatchedOf("unmatched-subdivision-part").length, 2);
    assert.equal(snapshot.unmatched.some((row) => row.fillId === fillId(4, 1) && row.partId === null), false);
    assert.equal(snapshot.intents.find((intent) => intent.type === "short-option")?.state, "closed");
    assert.equal(
      snapshot.intents.find((intent) => intent.type === "short-option")?.closeReason,
      "assignment",
    );
    assert.equal(snapshot.intents.find((intent) => intent.type === "long-stock")?.state, "open");
    assert.equal(snapshot.unmatched.some((row) => row.fillId === fillId(4) && row.partId === null), false);
  });

  it("leaves the unclaimed stock leg unmatched when the option leg is hand-matched", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T13:00:00Z",
        orderId: 1,
        legs: [{ instrument: equityInstrument("NVDA"), amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:00:00Z",
        orderId: 3,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 CALL",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: -100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(3), partId: null },
        { fillId: fillId(4), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    const option = snapshot.intents.find((intent) => intent.type === "short-option");
    const stock = snapshot.intents.find((intent) => intent.type === "long-stock");
    assert.equal(option?.state, "closed");
    assert.equal(option?.closeReason, "manual-match");
    assert.equal(stock?.state, "open");
    assert.equal(stock?.openQuantity.toString(), "100");
    assert.equal(
      snapshot.unmatched.find((row) => row.fillId === fillId(4, 1))?.reason,
      "assignment-conditions-failed",
    );
    assert.equal(snapshot.unmatched.some((row) => row.fillId === fillId(4)), false);
  });

  it("closes the call and leaves spanning shares unmatched", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T13:00:00Z",
        orderId: 1,
        legs: [{ instrument: equityInstrument("NVDA"), amount: 40, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T13:30:00Z",
        orderId: 2,
        legs: [{ instrument: optionInstrument(NVDA_JUL_PUT_100), amount: -1, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:00:00Z",
        orderId: 3,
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
    ];
    const snapshot = conserved(transactions, bookFrom(transactions), AFTER);
    const call = snapshot.intents.find(
      (intent) => intent.type === "short-option" && intent.instrument.key().includes(":call:"),
    );
    assert.equal(call?.state, "closed");
    assert.equal(call?.closeReason, "assignment");
    assert.equal(snapshot.unmatchedOf("call-assignment-shares-across-lots").length, 1);
    assert.equal(
      snapshot.intents.filter((intent) => intent.type === "long-stock").every((intent) => intent.state === "open"),
      true,
    );
  });

  it("closes a short put when the shares were hand-matched and does not open a second stock intent", () => {
    const transactions = [
      transaction({
        activityId: 2,
        time: "2026-06-01T14:00:00Z",
        orderId: 2,
        legs: [{ instrument: optionInstrument(NVDA_JUL_PUT_100), amount: -1, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 PUT",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_PUT_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: 100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(3, 1), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    const put = snapshot.intents.find((intent) => intent.type === "short-option");
    const stocks = snapshot.intents.filter((intent) => intent.type === "long-stock");
    assert.equal(put?.state, "closed");
    assert.equal(put?.closeReason, "assignment");
    assert.equal(stocks.length, 1);
    assert.equal(stocks[0]?.state, "open");
    assert.equal(stocks[0]?.openQuantity.toString(), "100");
    const shareHolders = snapshot.intents.filter((intent) =>
      [...intent.openingLegs, ...intent.closingLegs].some((leg) => leg.fill.id === fillId(3, 1)),
    );
    assert.equal(shareHolders.length, 1);
    assert.equal(snapshot.unmatched.some((row) => row.fillId === fillId(3, 1)), false);
  });

  it("closes a short call inside a campaign and keeps the campaign", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 1,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 2,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_110), amount: -1, price: 2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T13:00:00Z",
        orderId: 3,
        legs: [{ instrument: equityInstrument("NVDA"), amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 CALL",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: -100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ];
    const book = bookFrom(transactions);
    const ids = book
      .derive(AFTER)
      .intents.filter((intent) => intent.type === "short-option")
      .map((intent) => intent.id);
    book.declareRoll({ intentIds: ids, declaredAt: DECLARED_AT });
    const snapshot = conserved(transactions, book, AFTER);
    const assigned = snapshot.intents.find(
      (intent) => intent.type === "short-option" && intent.closeReason === "assignment",
    );
    assert.ok(assigned);
    assert.equal(assigned.state, "closed");
    assert.ok(assigned.campaignId);
    assert.equal(snapshot.campaigns.length, 1);
    assert.equal(
      snapshot.campaigns[0]?.members.some((member) => member.id === assigned.id),
      true,
    );
  });
});

describe("only intents open at the fill's time count", () => {
  it("auto-matches day-1 STO/BTC as one closed short when a day-2 hand-built open exists", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-02T14:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -3, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-02T14:05:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.1, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(3), partId: null },
        { fillId: fillId(4), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    const closed = snapshot.intents.filter((intent) => intent.state === "closed");
    const open = snapshot.intents.filter((intent) => intent.state === "open");
    assert.equal(closed.length, 1);
    assert.equal(closed[0]?.closeReason, "full-match");
    assert.equal(closed[0]?.openQuantity.toString(), "5");
    assert.ok(closed[0]?.realizedPnl);
    assertMoney(closed[0].realizedPnl.gross, "550");
    assertMoney(closed[0].realizedPnl.fees, "1.3");
    assertMoney(closed[0].realizedPnl.net, "548.7");
    assert.equal(open.length, 1);
    assert.equal(open[0]?.openQuantity.toString(), "5");
    assert.equal(snapshot.unmatched.length, 0);
  });

  it("auto-closes day-1 stock when a day-2 hand-built stock intent exists", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: equityInstrument("AMZN"), amount: -100, price: 110, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-02T14:00:00Z",
        orderId: 12,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 40, price: 95, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-02T14:05:00Z",
        orderId: 13,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 60, price: 96, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(3), partId: null },
        { fillId: fillId(4), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    const closed = snapshot.intents.filter((intent) => intent.state === "closed");
    const open = snapshot.intents.filter((intent) => intent.state === "open");
    assert.equal(closed.length, 1);
    assert.equal(closed[0]?.type, "long-stock");
    assert.equal(closed[0]?.closeReason, "full-match");
    assert.ok(closed[0]?.realizedPnl);
    assertMoney(closed[0].realizedPnl.gross, "2000");
    assert.equal(open.length, 1);
    assert.equal(open[0]?.openQuantity.toString(), "100");
    assert.equal(snapshot.unmatchedOf("multi-lot-stock-sale").length, 0);
    assert.equal(snapshot.unmatchedOf("scale-in").length, 0);
    assert.equal(snapshot.unmatched.length, 0);
  });

  it("a hand-built intent that opened before a fill still blocks scale-in", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -3, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.2, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AS_OF);
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.equal(snapshot.intents[0]?.openQuantity.toString(), "5");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "scale-in");
  });

  it("a hand-built intent that opened before a fill is the close target", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -3, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AS_OF);
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "closed");
    assert.equal(snapshot.intents[0]?.closeReason, "full-match");
    assert.equal(snapshot.unmatched.length, 0);
  });

  it("two hand-built intents both open at the fill time stay unmatched", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -4, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -6, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 6, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(1), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [{ fillId: fillId(2), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AS_OF);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.equal(snapshot.intents.length, 2);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "ambiguous-close");
  });

  it("a hand-closed intent that was still open at the fill's time blocks scale-in", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T16:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.2, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AS_OF);
    assert.equal(snapshot.intents.filter((intent) => intent.state === "closed").length, 1);
    assert.equal(snapshot.intents.filter((intent) => intent.state === "open").length, 0);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "scale-in");
  });

  it("breaks a time tie with Fill.compare so a later activity does not block an earlier auto-match", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -3, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T14:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.1, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(3), partId: null },
        { fillId: fillId(4), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AS_OF);
    const closed = snapshot.intents.filter((intent) => intent.state === "closed");
    const open = snapshot.intents.filter((intent) => intent.state === "open");
    assert.equal(closed.length, 1);
    assert.equal(closed[0]?.closeReason, "full-match");
    assert.equal(open.length, 1);
    assert.equal(snapshot.unmatched.length, 0);
  });
});

describe("option closes use intents open at the fill's time", () => {
  it("leaves Peter's short-option 3:00 buy unmatched when two shorts were open", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T18:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.3, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(2), partId: null },
        { fillId: fillId(4), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: "2026-06-01T19:00:00Z",
    });
    const snapshot = conserved(transactions, book, "2026-06-01T20:00:00Z");
    const closed = snapshot.intents.filter((intent) => intent.state === "closed");
    const open = snapshot.intents.filter((intent) => intent.state === "open");
    assert.equal(closed.length, 1);
    assert.equal(closed[0]?.closeReason, "manual-match");
    assert.equal(closed[0]?.openQuantity.toString(), "5");
    assert.equal(open.length, 1);
    assert.equal(open[0]?.openQuantity.toString(), "5");
    assert.equal(open[0]?.closeReason, null);
    assert.equal(open[0]?.closingLegs.length, 0);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.deepEqual(
      closed[0]?.closingLegs.map((leg) => leg.fill.id),
      [fillId(4)],
    );
    assert.equal(open[0]?.realizedPnl, null);
    const booked = closed[0]?.realizedPnl;
    assert.ok(booked);
    assert.equal(snapshot.realizedPnl().net.amount.toString(), booked.net.amount.toString());
  });

  it("leaves Peter's long-option 3:00 sell unmatched when two longs were open", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 2, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T18:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 2.1, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(2), partId: null },
        { fillId: fillId(4), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: "2026-06-01T19:00:00Z",
    });
    const snapshot = conserved(transactions, book, "2026-06-01T20:00:00Z");
    const closed = snapshot.intents.filter((intent) => intent.state === "closed");
    const open = snapshot.intents.filter((intent) => intent.state === "open");
    assert.equal(closed.length, 1);
    assert.equal(closed[0]?.closeReason, "manual-match");
    assert.equal(open.length, 1);
    assert.equal(open[0]?.type, "long-option");
    assert.equal(open[0]?.closingLegs.length, 0);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.deepEqual(
      closed[0]?.closingLegs.map((leg) => leg.fill.id),
      [fillId(4)],
    );
    assert.equal(open[0]?.realizedPnl, null);
    const booked = closed[0]?.realizedPnl;
    assert.ok(booked);
    assert.equal(snapshot.realizedPnl().net.amount.toString(), booked.net.amount.toString());
  });

  it("leaves an ambiguous close unmatched when two shorts are open and none is hand-closed", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(1), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [{ fillId: fillId(2), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AS_OF);
    assert.equal(snapshot.intents.length, 2);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("labels a close target-already-matched when the only open-at-time intent is later hand-closed", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T18:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.3, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(3), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: "2026-06-01T19:00:00Z",
    });
    const snapshot = conserved(transactions, book, "2026-06-01T20:00:00Z");
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "closed");
    assert.equal(snapshot.intents[0]?.closeReason, "manual-match");
    assert.equal(
      snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason,
      "target-already-matched",
    );
  });

  it("auto-closes sell 5 / buy 5 when a later hand-built intent sits elsewhere in time", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-02T14:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -8, price: 1.2, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(3), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    const closed = snapshot.intents.filter((intent) => intent.state === "closed");
    const open = snapshot.intents.filter((intent) => intent.state === "open");
    assert.equal(closed.length, 1);
    assert.equal(closed[0]?.closeReason, "full-match");
    assert.equal(closed[0]?.openQuantity.toString(), "5");
    assert.equal(open.length, 1);
    assert.equal(open[0]?.openQuantity.toString(), "8");
    assert.equal(snapshot.unmatched.length, 0);
  });

  it("ignores a hand-built intent that was hand-closed before the fill's time", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:30:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T15:30:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.3, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, "2026-06-01T16:00:00Z");
    const closed = snapshot.intents.filter((intent) => intent.state === "closed");
    assert.equal(closed.length, 2);
    assert.equal(closed.some((intent) => intent.closeReason === "manual-match"), true);
    assert.equal(closed.some((intent) => intent.closeReason === "full-match"), true);
    assert.equal(snapshot.unmatched.length, 0);
  });
});

describe("rule 4 requires the share leg in the same account", () => {
  it("leaves assignment unmatched when the shares are in another account", () => {
    const transactions = [
      transaction({
        activityId: 3,
        time: "2026-06-01T14:00:00Z",
        orderId: 3,
        accountNumber: ACCOUNT,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-20T20:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 CALL",
        type: "RECEIVE_AND_DELIVER",
        accountNumber: ACCOUNT,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" }],
      }),
      Fill.fromFacts({
        id: fillId(4, 1),
        activityId: "4",
        itemIndex: 1,
        instrument: equityInstrument("NVDA"),
        side: "sell",
        effect: "automatic",
        quantity: Decimal.parse("100"),
        price: Money.parse("100"),
        fees: Money.parse("0"),
        time: Instant.parse("2026-06-20T20:00:00Z"),
        orderId: null,
        origin: "assignment",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 CALL",
        accountKey: ACCOUNT_B,
      }),
    ];
    const snapshot = conserved(transactions, bookFrom(transactions), AFTER);
    const short = snapshot.intents.find((intent) => intent.type === "short-option");
    assert.equal(short?.state, "open");
    assert.equal(short?.closeReason, null);
    assert.equal(snapshot.intents.some((intent) => intent.closeReason === "assignment"), false);
    assert.equal(snapshot.unmatchedOf("assignment-conditions-failed").length, 2);
    assert.equal(snapshot.unmatched.some((row) => row.fillId === fillId(4)), true);
    assert.equal(snapshot.unmatched.some((row) => row.fillId === fillId(4, 1)), true);
  });
});

describe("sum-of-several uses quantities open at the rows' time", () => {
  it("keeps day-1 scale-in and over-close when a next-day hand-built sell would make them sum", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-02T14:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -8, price: 1.2, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(4), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason, "scale-in");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "over-close");
    const open = snapshot.intents.filter((intent) => intent.state === "open");
    assert.equal(open.length, 2);
    assert.equal(open.some((intent) => intent.openQuantity.toString() === "2"), true);
    assert.equal(open.some((intent) => intent.openQuantity.toString() === "8"), true);
  });

  it("keeps the scale-in and the ambiguous close when a later leg would have balanced the counts", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:30:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.3, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T15:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 6, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 5,
        time: "2026-06-02T14:00:00Z",
        orderId: 14,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.2, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(3), partId: null },
        { fillId: fillId(5), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason, "scale-in");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(4))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("does not count a later opening leg that would make an unbalanced close look like a sum", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:30:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.3, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T15:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 8, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 5,
        time: "2026-06-02T14:00:00Z",
        orderId: 14,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.2, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(3), partId: null },
        { fillId: fillId(5), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason, "scale-in");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(4))?.reason, "ambiguous-close");
  });

  it("does not mix a long open into a short sum-of-several", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:10:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T15:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const snapshot = conserved(transactions, bookFrom(transactions), AS_OF);
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 2);
    assert.equal(snapshot.unmatchedOf("reversal").length, 1);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "reversal");
  });

  it("uses sum-of-several when several closes balance one open", () => {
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
      transaction({
        activityId: 3,
        time: "2026-06-01T15:05:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 6, price: 0.3, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 2);
    assert.equal(snapshot.unmatchedOf("partial-close").length, 0);
    assert.equal(snapshot.intents[0]?.state, "open");
  });

  it("leaves the close ambiguous when two open intents balance it", () => {
    const transactions = [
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
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(1), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [{ fillId: fillId(2), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AS_OF);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("keeps sell 5 twice / buy back 10 as sum-of-several", () => {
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
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason, "sum-of-several");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "sum-of-several");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 2);
    assert.equal(snapshot.intents[0]?.state, "open");
  });

  it("keeps sell 10 / buy back 4 twice as partial closes", () => {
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
      transaction({
        activityId: 3,
        time: "2026-06-01T16:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 4, price: 0.3, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.unmatchedOf("partial-close").length, 2);
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.equal(snapshot.intents[0]?.openQuantity.toString(), "10");
  });

  it("does not let a close-with-no-open fill a later ambiguous close", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T13:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.5, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:30:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T15:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(3), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(1))?.reason, "close-with-no-open");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(4))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.intents.length, 2);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("does not let an early close-with-no-open turn a later over-close into a sum", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T13:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 3, price: 0.5, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:30:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T15:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 7, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const snapshot = conserved(transactions, bookFrom(transactions), AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(1))?.reason, "close-with-no-open");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "scale-in");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(4))?.reason, "over-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.openQuantity.toString(), "5");
    assert.equal(snapshot.intents[0]?.state, "open");
  });

  it("does not count a close from an earlier cycle that has since closed", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T09:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T09:30:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 3, price: 0.5, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T10:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T14:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 5,
        time: "2026-06-01T14:30:00Z",
        orderId: 14,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 6,
        time: "2026-06-01T15:00:00Z",
        orderId: 15,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 7, price: 0.3, positionEffect: "CLOSING" }],
      }),
    ];
    const snapshot = conserved(transactions, bookFrom(transactions), AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason, "partial-close");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(5))?.reason, "scale-in");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(6))?.reason, "over-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    const closed = snapshot.intents.find((intent) => intent.closeReason === "full-match");
    assert.equal(closed?.openingLegs[0]?.fill.id, fillId(1));
    assert.equal(closed?.closingLegs[0]?.fill.id, fillId(3));
  });

  it("does not count a scale-in whose intent a full match has already closed", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T09:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T09:30:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 2, price: 0.5, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T10:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T11:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 5,
        time: "2026-06-01T14:00:00Z",
        orderId: 14,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 6,
        time: "2026-06-01T15:00:00Z",
        orderId: 15,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.3, positionEffect: "CLOSING" }],
      }),
    ];
    const snapshot = conserved(transactions, bookFrom(transactions), AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason, "partial-close");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "scale-in");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(6))?.reason, "over-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.intents.length, 2);
    const morning = snapshot.intents.find((intent) => intent.openingLegs[0]?.fill.id === fillId(1));
    assert.ok(morning);
    assert.equal(morning.closeReason, "full-match");
    assert.equal(morning.closingLegs[0]?.fill.id, fillId(4));
    assert.equal(morning.openingLegs.length, 1);
    assert.ok(morning.realizedPnl);
    assertMoney(morning.realizedPnl.gross, "550");
    const afternoon = snapshot.intents.find((intent) => intent.openingLegs[0]?.fill.id === fillId(5));
    assert.ok(afternoon);
    assert.equal(afternoon.state, "open");
    assert.equal(afternoon.openQuantity.toString(), "5");
    assert.equal(afternoon.closingLegs.length, 0);
  });

  it("still sums a later sell 5 twice / buy back 10 when a morning scale-in is stale", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T09:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T09:30:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T10:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T14:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 5,
        time: "2026-06-01T14:30:00Z",
        orderId: 14,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 6,
        time: "2026-06-01T15:00:00Z",
        orderId: 15,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.3, positionEffect: "CLOSING" }],
      }),
    ];
    const snapshot = conserved(transactions, bookFrom(transactions), AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason, "scale-in");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(5))?.reason, "sum-of-several");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(6))?.reason, "sum-of-several");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 2);
    assert.equal(snapshot.intents.length, 2);
    const morning = snapshot.intents.find((intent) => intent.closeReason === "full-match");
    assert.ok(morning);
    assert.equal(morning.openingLegs[0]?.fill.id, fillId(1));
    assert.equal(morning.closingLegs[0]?.fill.id, fillId(3));
    const afternoon = snapshot.intents.find((intent) => intent.state === "open");
    assert.ok(afternoon);
    assert.equal(afternoon.openingLegs[0]?.fill.id, fillId(4));
    assert.equal(afternoon.openQuantity.toString(), "5");
    assert.equal(afternoon.closingLegs.length, 0);
  });

  it("does not count a scale-in of an intent a manual match closed before the group", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T09:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T10:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T11:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T14:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 5,
        time: "2026-06-01T15:00:00Z",
        orderId: 14,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.3, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(3), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason, "scale-in");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(5))?.reason, "over-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.intents.length, 2);
    const morning = snapshot.intents.find((intent) => intent.openingLegs[0]?.fill.id === fillId(1));
    assert.ok(morning);
    assert.equal(morning.closeReason, "manual-match");
    assert.equal(morning.closingLegs[0]?.fill.id, fillId(3));
    assert.ok(morning.realizedPnl);
    assertMoney(morning.realizedPnl.gross, "550");
    const afternoon = snapshot.intents.find((intent) => intent.state === "open");
    assert.ok(afternoon);
    assert.equal(afternoon.openingLegs[0]?.fill.id, fillId(4));
    assert.equal(afternoon.closingLegs.length, 0);
  });

  it("counts a scale-in whose intent a manual match closes after the group's close", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T09:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T10:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T15:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.3, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 5,
        time: "2026-06-01T16:00:00Z",
        orderId: 14,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(3), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(5), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason, "scale-in");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(4))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.intents.length, 2);
    const morning = snapshot.intents.find((intent) => intent.openingLegs[0]?.fill.id === fillId(1));
    assert.ok(morning);
    assert.equal(morning.closeReason, "manual-match");
    assert.equal(morning.closingLegs[0]?.fill.id, fillId(5));
    const afternoon = snapshot.intents.find((intent) => intent.openingLegs[0]?.fill.id === fillId(3));
    assert.ok(afternoon);
    assert.equal(afternoon.state, "open");
    assert.equal(afternoon.closingLegs.length, 0);
  });

  it("does not attribute a scale-in or sum the close when two intents were open", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:10:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.3, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-01T15:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(1), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [{ fillId: fillId(2), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "scale-in");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(4))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.intents.length, 2);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.ok(snapshot.realizedPnl().isZero());
  });
});

describe("an ambiguous close is never folded into a sum", () => {
  const call = optionInstrument(NVDA_JUL_CALL_100);

  function opt(
    activityId: number,
    time: string,
    amount: number,
    effect: "OPENING" | "CLOSING",
    price = 1,
  ) {
    return transaction({
      activityId,
      time,
      orderId: activityId,
      legs: [{ instrument: call, amount, price, positionEffect: effect }],
    });
  }

  function reason(snapshot: ReturnType<typeof conserved>, activityId: number): string | undefined {
    return snapshot.unmatched.find((row) => row.fillId === fillId(activityId))?.reason;
  }

  it("does not fold an ambiguous close from a since-closed intent into the survivor", () => {
    const transactions = [
      opt(1, "2026-06-01T09:00:00Z", -5, "OPENING", 1.5),
      opt(2, "2026-06-01T09:30:00Z", -5, "OPENING", 1.4),
      opt(3, "2026-06-01T10:00:00Z", -5, "OPENING", 1.2),
      opt(4, "2026-06-01T10:30:00Z", 2, "CLOSING", 0.5),
      opt(5, "2026-06-01T12:00:00Z", 5, "CLOSING", 0.4),
      opt(6, "2026-06-01T15:00:00Z", 3, "CLOSING", 0.3),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(3), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(5), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(
      [2, 4, 6].map((id) => `${String(id)}:${reason(snapshot, id) ?? "placed"}`).join(" "),
      "2:scale-in 4:ambiguous-close 6:partial-close",
    );
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    const closed = snapshot.intents.find((intent) => intent.closeReason === "manual-match");
    assert.equal(closed?.openingLegs[0]?.fill.id, fillId(1));
    assert.equal(closed?.closingLegs[0]?.fill.id, fillId(5));
    assert.ok(closed?.realizedPnl);
    assertMoney(closed.realizedPnl.gross, "550");
    const survivor = snapshot.intents.find((intent) => intent.state === "open");
    assert.equal(survivor?.openingLegs[0]?.fill.id, fillId(3));
    assert.equal(survivor?.openQuantity.toString(), "5");
    assert.equal(survivor?.closingLegs.length, 0);
    assert.equal(snapshot.unresolvedDeclarations.length, 0);
  });

  it("does not sum two survivors to an ambiguous close that also saw a since-closed third intent", () => {
    const transactions = [
      opt(1, "2026-06-01T09:00:00Z", -5, "OPENING", 1.5),
      opt(2, "2026-06-01T10:00:00Z", -5, "OPENING", 1.3),
      opt(3, "2026-06-01T10:30:00Z", -5, "OPENING", 1.2),
      opt(4, "2026-06-01T11:00:00Z", 10, "CLOSING", 0.4),
      opt(5, "2026-06-01T12:00:00Z", 5, "CLOSING", 0.3),
      opt(6, "2026-06-01T13:00:00Z", -1, "OPENING", 1.1),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(2), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [{ fillId: fillId(3), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(5), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(
      [4, 6].map((id) => `${String(id)}:${reason(snapshot, id) ?? "placed"}`).join(" "),
      "4:ambiguous-close 6:scale-in",
    );
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.intents.filter((intent) => intent.state === "open").length, 2);
    assert.equal(snapshot.intents.find((intent) => intent.closeReason === "manual-match")?.closingLegs.length, 1);
  });

  it("does not false-sum a long option the same way", () => {
    const long = (activityId: number, time: string, amount: number, effect: "OPENING" | "CLOSING") =>
      transaction({
        activityId,
        time,
        orderId: activityId,
        legs: [{ instrument: call, amount, price: 2, positionEffect: effect }],
      });
    const transactions = [
      long(1, "2026-06-01T09:00:00Z", 5, "OPENING"),
      long(2, "2026-06-01T09:30:00Z", 5, "OPENING"),
      long(3, "2026-06-01T10:00:00Z", 5, "OPENING"),
      long(4, "2026-06-01T10:30:00Z", -2, "CLOSING"),
      long(5, "2026-06-01T12:00:00Z", -5, "CLOSING"),
      long(6, "2026-06-01T15:00:00Z", -3, "CLOSING"),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(3), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(5), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(
      [2, 4, 6].map((id) => `${String(id)}:${reason(snapshot, id) ?? "placed"}`).join(" "),
      "2:scale-in 4:ambiguous-close 6:partial-close",
    );
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    const closed = snapshot.intents.find((intent) => intent.closeReason === "manual-match");
    assert.equal(closed?.openingLegs[0]?.fill.id, fillId(1));
    assert.equal(closed?.closingLegs[0]?.fill.id, fillId(5));
    assert.equal(closed?.openQuantity.toString(), "5");
    const survivor = snapshot.intents.find((intent) => intent.state === "open");
    assert.equal(survivor?.openingLegs[0]?.fill.id, fillId(3));
    assert.equal(survivor?.openQuantity.toString(), "5");
    assert.equal(survivor?.closingLegs.length, 0);
  });
});

describe("a straddling intent is open from its first leg", () => {
  it("leaves Peter's BTC of 5 unmatched as ambiguous-close when a short straddles 15:00", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:30:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -3, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-02T14:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.2, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(2), partId: null },
        { fillId: fillId(4), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("partial-close").length, 0);
    assert.equal(snapshot.unmatchedOf("close-with-no-open").length, 0);
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.equal(snapshot.intents.length, 2);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.equal(snapshot.intents.every((intent) => intent.closingLegs.length === 0), true);
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("leaves a BTC of 3 unmatched as ambiguous-close on the same straddling tape", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:30:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -3, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 3, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-02T14:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.2, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(2), partId: null },
        { fillId: fillId(4), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("partial-close").length, 0);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("leaves Peter's long STC of 5 unmatched as ambiguous-close when a long straddles 15:00", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:30:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 3, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 2, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-02T14:00:00Z",
        orderId: 13,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 2, price: 1.2, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(2), partId: null },
        { fillId: fillId(4), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("partial-close").length, 0);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.equal(snapshot.intents.every((intent) => intent.type === "long-option"), true);
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("labels the only straddling short target-not-yet-complete", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:30:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -3, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-02T14:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -2, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const full = conserved(transactions, book, AFTER);
    assert.equal(full.unmatched.find((row) => row.fillId === fillId(3))?.reason, "target-not-yet-complete");
    assert.equal(full.unmatchedOf("partial-close").length, 0);
    assert.equal(full.unmatchedOf("close-with-no-open").length, 0);
    assert.equal(full.intents.length, 1);
    assert.equal(full.intents[0]?.state, "open");
    assert.equal(full.intents[0]?.openQuantity.toString(), "5");
    assert.ok(full.realizedPnl().isZero());

    const firstOpen = transactions[0];
    const secondOpen = transactions[1];
    assert.ok(firstOpen && secondOpen);
    const earlyClose = [
      firstOpen,
      secondOpen,
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 3, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const partialBook = bookFrom(earlyClose);
    partialBook.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const partial = conserved(earlyClose, partialBook, AFTER);
    assert.equal(partial.unmatched.find((row) => row.fillId === fillId(3))?.reason, "target-not-yet-complete");
    assert.equal(partial.unmatchedOf("partial-close").length, 0);
    assert.equal(partial.intents[0]?.state, "open");
  });

  it("leaves a stock sale unmatched when a second lot's intent straddles the sale", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:30:00Z",
        orderId: 11,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 40, price: 95, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: equityInstrument("AMZN"), amount: -100, price: 110, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-02T14:00:00Z",
        orderId: 13,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 60, price: 96, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(2), partId: null },
        { fillId: fillId(4), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "multi-lot-stock-sale");
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.equal(snapshot.intents.length, 2);
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("labels a sole straddling stock intent target-not-yet-complete", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-02T14:00:00Z",
        orderId: 11,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 50, price: 95, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: equityInstrument("AMZN"), amount: -100, price: 110, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AFTER);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "target-not-yet-complete");
    assert.equal(snapshot.unmatchedOf("partial-close").length, 0);
    assert.equal(snapshot.unmatchedOf("close-with-no-open").length, 0);
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.equal(snapshot.intents[0]?.openQuantity.toString(), "150");
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("labels a sole later-hand-closed stock lot target-already-matched", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: equityInstrument("AMZN"), amount: -100, price: 110, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T18:00:00Z",
        orderId: 12,
        legs: [{ instrument: equityInstrument("AMZN"), amount: -100, price: 112, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(3), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: "2026-06-01T19:00:00Z",
    });
    const snapshot = conserved(transactions, book, "2026-06-01T20:00:00Z");
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "closed");
    assert.equal(snapshot.intents[0]?.closeReason, "manual-match");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(2))?.reason, "target-already-matched");
    assert.equal(snapshot.unmatchedOf("close-with-no-open").length, 0);
  });

  it("labels call-assignment shares target-already-matched when the only lot is later hand-closed", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("NVDA"), amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:30:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-20T18:00:00Z",
        orderId: 12,
        legs: [{ instrument: equityInstrument("NVDA"), amount: -100, price: 112, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-20T15:00:00Z",
        description: "ASSIGNED 1 NVDA 07/17/2026 100.00 CALL",
        type: "RECEIVE_AND_DELIVER",
        legs: [
          { instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: equityInstrument("NVDA"), amount: -100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(3), partId: null },
      ],
      target: { kind: "closed-intent" },
      declaredAt: "2026-06-20T19:00:00Z",
    });
    const snapshot = conserved(transactions, book, AFTER);
    const call = snapshot.intents.find((intent) => intent.type === "short-option");
    assert.equal(call?.state, "closed");
    assert.equal(call?.closeReason, "assignment");
    const stock = snapshot.intents.find((intent) => intent.type === "long-stock");
    assert.equal(stock?.state, "closed");
    assert.equal(stock?.closeReason, "manual-match");
    assert.equal(
      snapshot.unmatched.find((row) => row.fillId === fillId(4, 1))?.reason,
      "target-already-matched",
    );
    assert.equal(snapshot.intents.some((intent) => intent.closeReason === "full-match"), false);
  });
});

describe("unresolved declarations are flagged", () => {
  it("a healthy book has an empty unresolved list", () => {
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
    ]).derive(AS_OF);
    assert.equal(snapshot.unresolvedDeclarations.length, 0);
    assert.equal(snapshot.intents[0]?.state, "closed");
  });

  it("flags fill-missing on a manual match and leaves other fills to auto-match", () => {
    const transactions = [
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
    ];
    const book = bookFrom(transactions);
    book.loadDeclarations([
      new ManualMatchDeclaration(
        [{ fillId: "gone:0", partId: null }],
        { kind: "open-intent" },
        Instant.parse(DECLARED_AT),
      ),
    ]);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.unresolvedDeclarations.length, 1);
    assert.equal(snapshot.unresolvedDeclarations[0]?.reason, "fill-missing");
    assert.equal(snapshot.unresolvedDeclarations[0]?.kind, "manual-match");
    assert.equal(snapshot.intents[0]?.state, "closed");
    assert.equal(snapshot.intents[0]?.closeReason, "full-match");
  });

  it("flags part-missing and leaves the real parts unmatched", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    const sub = new SubdivisionDeclaration(
      fillId(1),
      [
        { id: "a", quantity: Decimal.parse("4") },
        { id: "b", quantity: Decimal.parse("6") },
      ],
      Instant.parse(DECLARED_AT),
    );
    const match = new ManualMatchDeclaration(
      [{ fillId: fillId(1), partId: "gone" }],
      { kind: "open-intent" },
      Instant.parse(DECLARED_AT),
    );
    book.loadDeclarations([sub, match]);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.unresolvedDeclarations.some((row) => row.reason === "part-missing"), true);
    assert.equal(snapshot.unmatchedOf("unmatched-subdivision-part").length, 2);
    assert.equal(snapshot.intents.length, 0);
  });

  it("flags subdivision-missing when a match names a part that has no subdivision", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.loadDeclarations([
      new ManualMatchDeclaration(
        [{ fillId: fillId(1), partId: "a" }],
        { kind: "open-intent" },
        Instant.parse(DECLARED_AT),
      ),
    ]);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.unresolvedDeclarations[0]?.reason, "subdivision-missing");
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "open");
  });

  it("flags legs-cross-accounts and auto-matches each account separately", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        accountNumber: ACCOUNT,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        accountNumber: ACCOUNT_B,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.loadDeclarations([
      new ManualMatchDeclaration(
        [
          { fillId: fillId(1), partId: null },
          { fillId: fillId(2), partId: null },
        ],
        { kind: "open-intent" },
        Instant.parse(DECLARED_AT),
      ),
    ]);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.unresolvedDeclarations[0]?.reason, "legs-cross-accounts");
    assert.equal(snapshot.intents.length, 2);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
  });

  it("flags shape-invalid and sends the legs to unmatched with their normal reasons", () => {
    const transactions = [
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
    ];
    const book = bookFrom(transactions);
    book.loadDeclarations([
      new ManualMatchDeclaration(
        [
          { fillId: fillId(1), partId: null },
          { fillId: fillId(2), partId: null },
        ],
        { kind: "closed-intent" },
        Instant.parse(DECLARED_AT),
      ),
    ]);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.unresolvedDeclarations[0]?.reason, "shape-invalid");
    assert.equal(snapshot.intents[0]?.state, "open");
    assert.equal(snapshot.unmatchedOf("partial-close").length, 1);
  });

  it("flags parts-do-not-sum and auto-matches the fill whole", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1, positionEffect: "OPENING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.loadDeclarations([
      new SubdivisionDeclaration(
        fillId(1),
        [
          { id: "a", quantity: Decimal.parse("4") },
          { id: "b", quantity: Decimal.parse("5") },
        ],
        Instant.parse(DECLARED_AT),
      ),
    ]);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.unresolvedDeclarations[0]?.reason, "parts-do-not-sum");
    assert.equal(snapshot.unresolvedDeclarations[0]?.kind, "subdivision");
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.openQuantity.toString(), "10");
    assert.equal(snapshot.unmatched.length, 0);
  });

  it("flags a subdivision whose fill is gone", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
    ]);
    book.loadDeclarations([
      new SubdivisionDeclaration(
        "gone:0",
        [{ id: "a", quantity: Decimal.parse("1") }],
        Instant.parse(DECLARED_AT),
      ),
    ]);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.unresolvedDeclarations[0]?.reason, "fill-missing");
    assert.equal(snapshot.unresolvedDeclarations[0]?.kind, "subdivision");
    assert.equal(snapshot.intents.length, 1);
  });

  it("derive never throws on loaded garbage", () => {
    const transactions = [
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
        accountNumber: ACCOUNT_B,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.loadDeclarations([
      new ManualMatchDeclaration(
        [{ fillId: "nope", partId: null }],
        { kind: "closed-intent" },
        Instant.parse(DECLARED_AT),
      ),
      new ManualMatchDeclaration(
        [
          { fillId: fillId(1), partId: null },
          { fillId: fillId(2), partId: null },
        ],
        { kind: "closed-intent" },
        Instant.parse(DECLARED_AT),
      ),
      new ManualMatchDeclaration(
        [{ fillId: fillId(1), partId: "missing" }],
        { kind: "open-intent" },
        Instant.parse(DECLARED_AT),
      ),
      new SubdivisionDeclaration(
        fillId(1),
        [
          { id: "a", quantity: Decimal.parse("1") },
          { id: "b", quantity: Decimal.parse("1") },
        ],
        Instant.parse(DECLARED_AT),
      ),
      new SubdivisionDeclaration(
        "absent",
        [{ id: "z", quantity: Decimal.parse("1") }],
        Instant.parse(DECLARED_AT),
      ),
    ]);
    assert.doesNotThrow(() => book.derive(AS_OF));
    const snapshot = book.derive(AS_OF);
    assert.ok(snapshot.unresolvedDeclarations.length >= 4);
    const reasons = new Set(snapshot.unresolvedDeclarations.map((row) => row.reason));
    assert.equal(reasons.has("fill-missing"), true);
    assert.equal(reasons.has("legs-cross-accounts"), true);
    assert.equal(reasons.has("subdivision-missing"), true);
    assert.equal(reasons.has("parts-do-not-sum"), true);
  });
});

describe("a declared open intent can be auto-closed", () => {
  it("auto-closes the hand-built remainder after a partial close was matched from parts", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1, positionEffect: "OPENING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 4, price: 0.4, positionEffect: "CLOSING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.65 }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T16:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 6, price: 0.2, positionEffect: "CLOSING" }],
        fees: [{ feeType: "COMMISSION", cost: -0.39 }],
      }),
    ];
    const book = bookFrom(transactions);
    book.subdivide({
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
    const snapshot = conserved(transactions, book, "2026-06-01T17:00:00Z");
    const closed = snapshot.intents.filter((intent) => intent.state === "closed");
    assert.equal(closed.length, 2);
    const manual = closed.find((intent) => intent.closeReason === "manual-match");
    const auto = closed.find((intent) => intent.closeReason === "full-match");
    assert.ok(manual?.realizedPnl);
    assert.ok(auto?.realizedPnl);
    assertMoney(manual.realizedPnl.fees, "0.91");
    assertMoney(auto.realizedPnl.fees, "0.78");
    assert.equal(auto.openQuantity.toString(), "6");
    assert.equal(snapshot.unmatched.length, 0);
  });

  it("auto-closes an open intent hand-built from two whole fills", () => {
    const transactions = [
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
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -5, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [
        { fillId: fillId(1), partId: null },
        { fillId: fillId(2), partId: null },
      ],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AS_OF);
    assert.equal(snapshot.intents.length, 1);
    assert.equal(snapshot.intents[0]?.state, "closed");
    assert.equal(snapshot.intents[0]?.closeReason, "full-match");
    assert.equal(snapshot.intents[0]?.openQuantity.toString(), "10");
    assert.equal(snapshot.unmatched.length, 0);
  });

  it("leaves the close unmatched when two hand-built open intents could take it", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -4, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -6, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T15:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 6, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.manualMatch({
      legs: [{ fillId: fillId(1), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [{ fillId: fillId(2), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const snapshot = conserved(transactions, book, AS_OF);
    assert.equal(snapshot.intents.every((intent) => intent.state === "open"), true);
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "ambiguous-close");
    assert.equal(snapshot.unmatchedOf("sum-of-several").length, 0);
    assert.ok(snapshot.realizedPnl().isZero());
  });

  it("keeps a mismatched count unmatched against one hand-built open intent", () => {
    const open = transaction({
      activityId: 1,
      time: "2026-06-01T14:00:00Z",
      orderId: 10,
      legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -6, price: 1, positionEffect: "OPENING" }],
    });
    const partial = bookFrom([
      open,
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 4, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]);
    partial.manualMatch({
      legs: [{ fillId: fillId(1), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const under = partial.derive(AS_OF);
    assert.equal(under.intents[0]?.state, "open");
    assert.equal(under.unmatchedOf("partial-close").length, 1);

    const overBook = bookFrom([
      open,
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 10, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ]);
    overBook.manualMatch({
      legs: [{ fillId: fillId(1), partId: null }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    const over = overBook.derive(AS_OF);
    assert.equal(over.intents[0]?.state, "open");
    assert.equal(over.unmatchedOf("over-close").length, 1);
  });

  it("leaves an unnamed subdivision part unmatched", () => {
    const transactions = [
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
      transaction({
        activityId: 3,
        time: "2026-06-01T16:00:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 6, price: 0.2, positionEffect: "CLOSING" }],
      }),
    ];
    const book = bookFrom(transactions);
    book.subdivide({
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
    const snapshot = conserved(transactions, book, "2026-06-01T17:00:00Z");
    assert.equal(snapshot.unmatched.find((row) => row.partId === "b")?.reason, "unmatched-subdivision-part");
    assert.equal(snapshot.unmatched.find((row) => row.fillId === fillId(3))?.reason, "close-with-no-open");
    assert.equal(snapshot.intents.filter((intent) => intent.state === "open").length, 0);
  });
});

describe("a stock sale with more than one open lot is unmatched", () => {
  const amznPut = optionInstrument({
    underlying: "AMZN",
    right: "PUT",
    expiration: "2026-07-17",
    strike: 100,
  });

  it("does not pick the lot whose size equals the sale", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 40, price: 100, positionEffect: "OPENING" }],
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
        legs: [{ instrument: equityInstrument("AMZN"), amount: -40, price: 120, positionEffect: "CLOSING" }],
      }),
    ]).derive(AFTER);
    assert.equal(snapshot.unmatchedOf("multi-lot-stock-sale").length, 1);
    const openLots = snapshot.intents.filter((intent) => intent.type === "long-stock" && intent.state === "open");
    assert.equal(openLots.length, 2);
    assert.ok(snapshot.realizedPnl().isZero() || snapshot.intents.some((intent) => intent.type === "short-option" && intent.state === "closed"));
    assert.equal(openLots.some((intent) => intent.openQuantity.toString() === "40"), true);
    assert.equal(openLots.some((intent) => intent.openQuantity.toString() === "100"), true);
  });

  it("keeps call-assignment shares unmatched when another lot is also open", () => {
    const snapshot = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T13:00:00Z",
        orderId: 9,
        legs: [{ instrument: equityInstrument("NVDA"), amount: 40, price: 90, positionEffect: "OPENING" }],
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
    ]).derive(AFTER);
    const call = snapshot.intents.find(
      (intent) => intent.type === "short-option" && intent.instrument.key().includes(":call:"),
    );
    assert.equal(call?.state, "closed");
    assert.equal(snapshot.unmatchedOf("call-assignment-shares-across-lots").length, 1);
    const stocks = snapshot.intents.filter((intent) => intent.type === "long-stock");
    assert.equal(stocks.every((intent) => intent.state === "open"), true);
    assert.equal(stocks.length, 2);
  });

  it("uses partial-close and over-close when the only open lot has a different size", () => {
    const partial = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 100, price: 100, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: equityInstrument("AMZN"), amount: -40, price: 110, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    assert.equal(partial.unmatchedOf("partial-close").length, 1);
    assert.equal(partial.intents[0]?.state, "open");
    assert.equal(partial.intents[0]?.openQuantity.toString(), "100");

    const over = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: equityInstrument("AMZN"), amount: 40, price: 100, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 11,
        legs: [{ instrument: equityInstrument("AMZN"), amount: -100, price: 110, positionEffect: "CLOSING" }],
      }),
    ]).derive(AS_OF);
    assert.equal(over.unmatchedOf("over-close").length, 1);
    assert.equal(over.intents[0]?.state, "open");
  });
});

describe("rolls and manual-match shape are rejected at entry", () => {
  function twoOpens(): PositionBook {
    return bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_110), amount: -1, price: 2, positionEffect: "OPENING" }],
      }),
    ]);
  }

  it("rejects a second roll that names an intent already in a campaign", () => {
    const book = twoOpens();
    const ids = book.derive(AS_OF).intents.map((intent) => intent.id);
    book.declareRoll({ intentIds: ids, declaredAt: DECLARED_AT });
    const before = book.storedDeclarations().map((row) => row.id);
    assert.throws(
      () => book.declareRoll({ intentIds: [ids[0] ?? "missing"], declaredAt: "2026-06-01T16:05:00Z" }),
      (error: unknown) => error instanceof DomainError && /already in campaign/.test(error.message),
    );
    assert.deepEqual(book.storedDeclarations().map((row) => row.id), before);
    assert.equal(book.derive(AS_OF).campaigns.length, 1);
    assert.equal(book.derive(AS_OF).unmatchedCampaigns.length, 0);
  });

  it("rejects a manual match that would put an intent into a different campaign", () => {
    const book = twoOpens();
    const intents = book.derive(AS_OF).intents;
    const first = intents[0];
    const second = intents[1];
    assert.ok(first && second);
    const rollA = book.declareRoll({ intentIds: [first.id], declaredAt: DECLARED_AT });
    book.declareRoll({ intentIds: [second.id], declaredAt: "2026-06-01T16:05:00Z" });
    const before = book.storedDeclarations().map((row) => row.id);
    const opening = first.openingLegs[0];
    assert.ok(opening);
    assert.throws(
      () =>
        book.manualMatch({
          legs: [{ fillId: opening.fill.id, partId: null }],
          target: { kind: "campaign", rollId: book.storedDeclarations().find((row) => row.kind === "roll" && row.id !== rollA.id)?.id ?? "missing" },
          declaredAt: "2026-06-01T16:10:00Z",
        }),
      (error: unknown) => error instanceof DomainError && /already in campaign/.test(error.message),
    );
    assert.deepEqual(book.storedDeclarations().map((row) => row.id), before);
  });

  it("rejects a closed match that does not balance and an open match that closes", () => {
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
    const before = book.storedDeclarations().map((row) => row.id);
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
      (error: unknown) => error instanceof DomainError && /balance/.test(error.message),
    );
    assert.throws(
      () =>
        book.manualMatch({
          legs: [
            { fillId: fillId(1), partId: null },
            { fillId: fillId(2), partId: null },
          ],
          target: { kind: "open-intent" },
          declaredAt: DECLARED_AT,
        }),
      (error: unknown) => error instanceof DomainError && /open-intent/.test(error.message),
    );
    assert.throws(
      () =>
        book.manualMatch({
          legs: [{ fillId: fillId(2), partId: null }],
          target: { kind: "closed-intent" },
          declaredAt: DECLARED_AT,
        }),
      (error: unknown) => error instanceof DomainError && /opening leg/.test(error.message),
    );
    assert.throws(
      () =>
        book.manualMatch({
          legs: [
            { fillId: fillId(1), partId: null },
            { fillId: fillId(1), partId: null },
          ],
          target: { kind: "open-intent" },
          declaredAt: DECLARED_AT,
        }),
      (error: unknown) => error instanceof DomainError && /twice/.test(error.message),
    );
    assert.deepEqual(book.storedDeclarations().map((row) => row.id), before);
    assert.doesNotThrow(() => book.derive(AS_OF));
  });
});

describe("orphaned campaigns are flagged", () => {
  it("flags a campaign whose roll was undone and leaves the manual matches in place", () => {
    const book = bookFrom([
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 10,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T14:05:00Z",
        orderId: 11,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_110), amount: -1, price: 2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-01T14:10:00Z",
        orderId: 12,
        legs: [{ instrument: optionInstrument(NVDA_JUL_PUT_100), amount: -1, price: 1.2, positionEffect: "OPENING" }],
      }),
    ]);
    const ids = book.derive(AS_OF).intents.filter((intent) => intent.instrument.key().includes(":call:")).map((intent) => intent.id);
    const roll = book.declareRoll({ intentIds: ids, declaredAt: DECLARED_AT });
    book.manualMatch({
      legs: [{ fillId: fillId(3), partId: null }],
      target: { kind: "campaign", rollId: roll.id },
      declaredAt: DECLARED_AT,
    });
    assert.equal(book.derive(AS_OF).unmatchedCampaigns.length, 0);
    book.undo(roll.id);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.unmatchedCampaigns.length, 1);
    assert.equal(snapshot.unmatchedCampaigns[0]?.reason, "roll-undone");
    assert.equal(snapshot.unmatchedCampaigns[0]?.rollId, null);
    assert.equal(snapshot.campaigns.length, 1);
    assert.equal(snapshot.campaigns[0]?.members.length, 1);
    assert.equal(
      snapshot.intents.filter((intent) => intent.instrument.key().includes(":call:")).every((intent) => intent.campaignId === null),
      true,
    );
  });

  it("flags a roll that names an intent whose manual match was undone", () => {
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
    const four = book.manualMatch({
      legs: [{ fillId: fillId(1), partId: "a" }],
      target: { kind: "open-intent" },
      declaredAt: DECLARED_AT,
    });
    book.manualMatch({
      legs: [{ fillId: fillId(1), partId: "b" }],
      target: { kind: "open-intent" },
      declaredAt: "2026-06-01T16:05:00Z",
    });
    const joined = book.derive(AS_OF);
    const gone = joined.intents.find((intent) => intent.containsLeg(fillId(1), "a"));
    assert.ok(gone);
    book.declareRoll({
      intentIds: joined.intents.map((intent) => intent.id),
      declaredAt: "2026-06-01T16:10:00Z",
    });
    assert.equal(book.derive(AS_OF).unmatchedCampaigns.length, 0);
    book.undo(four.id);
    const snapshot = book.derive(AS_OF);
    assert.equal(snapshot.unmatchedCampaigns.length, 1);
    assert.equal(snapshot.unmatchedCampaigns[0]?.reason, "roll-names-missing-intent");
    assert.deepEqual(snapshot.unmatchedCampaigns[0]?.missingIntentIds, [gone.id]);
    assert.equal(snapshot.campaigns.length, 1);
    assert.equal(snapshot.campaigns[0]?.members.length, 1);
    assert.equal(snapshot.unmatchedOf("unmatched-subdivision-part").length, 1);
  });
});

describe("a missing-fill hold leaves a later full-match legal", () => {
  it("parks the short order's close and full-matches the next day's cycle", () => {
    const transactions = [
      transaction({
        activityId: 1,
        time: "2026-06-01T14:00:00Z",
        orderId: 1,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 2,
        time: "2026-06-01T15:00:00Z",
        orderId: 1,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: 3,
        time: "2026-06-02T14:00:00Z",
        orderId: 2,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: 4,
        time: "2026-06-02T15:00:00Z",
        orderId: 3,
        legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ];
    const order = new Order("1", "FILLED", Decimal.parse("3"), null);
    const held = conserved(transactions, bookFrom(transactions, [order]), AFTER);
    const parked = held.intents.find((intent) => intent.pendingCloses.length > 0);
    const later = held.intents.find((intent) => intent.closeReason === "full-match");
    assert.ok(parked);
    assert.ok(later);
    assert.equal(parked.state, "open");
    assert.equal(parked.flaggedMissingFill, true);
    assert.equal(parked.closeReason, null);
    assert.equal(parked.realizedPnl, null);
    assert.equal(parked.closingLegs.length, 0);
    assert.equal(parked.pendingCloses[0]?.fill.id, fillId(2));
    assert.equal(later.closingLegs[0]?.fill.id, fillId(4));
    assert.equal(later.flaggedMissingFill, false);
    assert.equal(later.openingLegs[0]?.fill.id, fillId(3));
    assert.equal(held.unmatched.length, 0);
    assert.deepEqual(held.missingFillOrderIds, ["1"]);

    const plain = bookFrom(transactions).derive(AFTER);
    const plainLater = plain.intents.find((intent) => intent.containsFill(fillId(4)));
    assert.equal(plain.intents.filter((intent) => intent.closeReason === "full-match").length, 2);
    assert.equal(later.realizedPnl?.gross.amount.toString(), plainLater?.realizedPnl?.gross.amount.toString());
    assert.equal(plainLater?.closingLegs[0]?.fill.id, fillId(4));
  });
});

describe("random declarations never make derive throw", () => {
  it("holds the quantity and account invariants for 300 sequences", { timeout: 120_000 }, () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      try {
        runSequence(seed);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`failing seed ${String(seed)}: ${detail}`);
      }
    }
  });
});

const CHECK_AS_OF = "2026-08-15T00:00:00Z";

function runSequence(seed: number): void {
  const rng = mulberry32(seed);
  const transactions = richTape();
  const book = bookFrom(transactions, [
    new Order("501", "FILLED", Decimal.parse("12"), null),
    new Order("505", "FILLED", Decimal.parse("2"), null),
    new Order("510", "FILLED", null, null),
  ]);
  const fills = flattenFills(transactions);
  for (let step = 0; step < 12; step += 1) {
    const before = book.storedDeclarations().map((row) => row.id);
    try {
      randomOp(book, fills, rng, step);
    } catch (error) {
      if (!(error instanceof DomainError)) {
        throw new Error(`step ${String(step)} threw ${error instanceof Error ? error.message : String(error)}`);
      }
      assert.deepEqual(
        book.storedDeclarations().map((row) => row.id),
        before,
        `step ${String(step)} changed declarations after ${error.message}`,
      );
    }
    let snapshot;
    try {
      snapshot = book.derive(CHECK_AS_OF);
    } catch (error) {
      throw new Error(`step ${String(step)} derive threw ${error instanceof Error ? error.message : String(error)}`);
    }
    const subdivisions = book.storedDeclarations().filter(
      (row): row is SubdivisionDeclaration => row.kind === DeclarationKind.Subdivision,
    );
    assertBookInvariants(fills, snapshot, subdivisions);
  }
}

function randomOp(book: PositionBook, fills: readonly Fill[], rng: () => number, step: number): void {
  const declaredAt = `2026-09-01T12:00:${String(step).padStart(2, "0")}Z`;
  const kind = Math.floor(rng() * 5);
  if (kind === 0) randomSubdivide(book, fills, rng, step, declaredAt);
  else if (kind === 1) randomManual(book, fills, rng, declaredAt);
  else if (kind === 2) randomRoll(book, rng, declaredAt);
  else if (kind === 3) randomAccept(book, rng, declaredAt);
  else randomUndo(book, rng);
}

function randomSubdivide(
  book: PositionBook,
  fills: readonly Fill[],
  rng: () => number,
  step: number,
  declaredAt: string,
): void {
  const fill = pick(rng, fills);
  const whole = fill ? Number(fill.quantity.toString()) : 0;
  const malformed = !fill || !Number.isInteger(whole) || whole < 2 || rng() < 0.25;
  if (malformed) {
    book.subdivide({
      fillId: fill && rng() < 0.8 ? fill.id : "missing-fill",
      parts: [
        { id: `p${String(step)}a`, quantity: "1" },
        { id: `p${String(step)}b`, quantity: "1" },
      ],
      declaredAt,
    });
    return;
  }
  const cut = 1 + Math.floor(rng() * (whole - 1));
  book.subdivide({
    fillId: fill.id,
    parts: [
      { id: `p${String(step)}a`, quantity: String(cut) },
      { id: `p${String(step)}b`, quantity: String(whole - cut) },
    ],
    declaredAt,
  });
}

function randomManual(
  book: PositionBook,
  fills: readonly Fill[],
  rng: () => number,
  declaredAt: string,
): void {
  const count = Math.floor(rng() * 4);
  const legs: LegRef[] = [];
  for (let index = 0; index < count; index += 1) {
    if (index === 1 && legs[0] && rng() < 0.15) {
      legs.push(legs[0]);
      continue;
    }
    legs.push(randomLeg(book, fills, rng));
  }
  const rolls = book.storedDeclarations().flatMap((row) => (row.kind === DeclarationKind.Roll ? [row.id] : []));
  const rollId = rng() < 0.5 ? (pick(rng, rolls) ?? "decl:roll:missing") : "decl:roll:missing";
  const gate = rng();
  const target: ManualMatchTarget =
    gate < 0.34
      ? { kind: "closed-intent" }
      : gate < 0.67
        ? { kind: "open-intent" }
        : { kind: "campaign", rollId };
  book.manualMatch({ legs, target, declaredAt });
}

function randomLeg(book: PositionBook, fills: readonly Fill[], rng: () => number): LegRef {
  if (rng() < 0.08) return { fillId: "no-such-fill", partId: null };
  const fill = pick(rng, fills);
  if (!fill) return { fillId: "no-such-fill", partId: null };
  const sub = book.storedDeclarations().find(
    (row): row is SubdivisionDeclaration =>
      row.kind === DeclarationKind.Subdivision && row.fillId === fill.id,
  );
  if (sub && rng() < 0.75) {
    const part = pick(rng, sub.parts);
    return { fillId: fill.id, partId: part?.id ?? "missing-part" };
  }
  if (rng() < 0.1) return { fillId: fill.id, partId: "missing-part" };
  return { fillId: fill.id, partId: null };
}

function randomRoll(book: PositionBook, rng: () => number, declaredAt: string): void {
  const ids = book.derive(CHECK_AS_OF).intents.map((intent) => intent.id);
  const chosen: string[] = [];
  const count = Math.floor(rng() * 4);
  for (let index = 0; index < count; index += 1) {
    if (rng() < 0.2) chosen.push("intent:missing");
    else {
      const id = pick(rng, ids);
      if (id) chosen.push(id);
    }
  }
  book.declareRoll({ intentIds: chosen, declaredAt });
}

function randomAccept(book: PositionBook, rng: () => number, declaredAt: string): void {
  const snapshot = book.derive(CHECK_AS_OF);
  const flag = pick(rng, snapshot.missingFillFlags);
  if (flag && rng() < 0.6) {
    book.acceptMissingFill({ orderId: flag.orderId, intentId: flag.intentId, declaredAt });
    return;
  }
  const intentId = pick(rng, snapshot.intents)?.id ?? "intent:missing";
  book.acceptMissingFill({
    orderId: rng() < 0.5 ? "501" : "no-such-order",
    intentId,
    declaredAt,
  });
}

function randomUndo(book: PositionBook, rng: () => number): void {
  const declarations = book.storedDeclarations();
  const id = declarations.length === 0 || rng() < 0.2
    ? "decl:missing"
    : (pick(rng, declarations)?.id ?? "decl:missing");
  book.undo(id);
}

function pick<T>(rng: () => number, items: readonly T[]): T | undefined {
  if (items.length === 0) return undefined;
  return items[Math.floor(rng() * items.length)];
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function richTape(): TradeBatch[] {
  const put90 = optionInstrument({ underlying: "NVDA", right: "PUT", expiration: "2026-07-17", strike: 90 });
  const call120 = optionInstrument({ underlying: "NVDA", right: "CALL", expiration: "2026-07-17", strike: 120 });
  const call130 = optionInstrument({ underlying: "NVDA", right: "CALL", expiration: "2026-07-17", strike: 130 });
  const call140 = optionInstrument({ underlying: "NVDA", right: "CALL", expiration: "2026-07-17", strike: 140 });
  return [
    transaction({
      activityId: 501,
      time: "2026-06-01T14:00:00Z",
      orderId: 501,
      legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -10, price: 1.5, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 502,
      time: "2026-06-01T14:30:00Z",
      orderId: 502,
      legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 4, price: 0.4, positionEffect: "CLOSING" }],
    }),
    transaction({
      activityId: 503,
      time: "2026-06-01T15:00:00Z",
      orderId: 503,
      legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_110), amount: -1, price: 2, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 504,
      time: "2026-06-01T15:10:00Z",
      orderId: 504,
      legs: [{ instrument: optionInstrument(NVDA_JUL_PUT_100), amount: 2, price: 1.2, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 505,
      time: "2026-06-01T15:20:00Z",
      orderId: 505,
      legs: [{ instrument: optionInstrument(NVDA_JUL_PUT_100), amount: -1, price: 0.8, positionEffect: "CLOSING" }],
    }),
    transaction({
      activityId: 506,
      time: "2026-06-01T15:30:00Z",
      orderId: 506,
      legs: [{ instrument: equityInstrument("NVDA"), amount: 40, price: 90, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 507,
      time: "2026-06-01T15:40:00Z",
      orderId: 507,
      legs: [{ instrument: equityInstrument("NVDA"), amount: 60, price: 91, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 508,
      time: "2026-06-01T16:00:00Z",
      orderId: 508,
      legs: [{ instrument: put90, amount: -1, price: 1.1, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 509,
      time: "2026-06-20T20:00:00Z",
      description: "ASSIGNED 1 NVDA 07/17/2026 90.00 PUT",
      type: "RECEIVE_AND_DELIVER",
      legs: [
        { instrument: put90, amount: 1, price: 0, positionEffect: "AUTOMATIC" },
        { instrument: equityInstrument("NVDA"), amount: 100, price: 90, positionEffect: "AUTOMATIC" },
      ],
    }),
    transaction({
      activityId: 510,
      time: "2026-06-20T21:00:00Z",
      description: "ASSIGNED 1 NVDA 07/17/2026 110.00 CALL",
      type: "RECEIVE_AND_DELIVER",
      legs: [
        { instrument: optionInstrument(NVDA_JUL_CALL_110), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
        { instrument: equityInstrument("NVDA"), amount: -100, price: 110, positionEffect: "AUTOMATIC" },
      ],
    }),
    transaction({
      activityId: 511,
      time: "2026-06-02T14:00:00Z",
      orderId: 511,
      legs: [{ instrument: call120, amount: -1, price: 0.5, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 512,
      time: "2026-07-18T02:00:00Z",
      description: "EXPIRED WORTHLESS",
      type: "RECEIVE_AND_DELIVER",
      legs: [{ instrument: call120, amount: 1, price: 0, positionEffect: "AUTOMATIC" }],
    }),
    transaction({
      activityId: 513,
      time: "2026-06-02T15:00:00Z",
      orderId: 512,
      legs: [{ instrument: call130, amount: 1, price: 3, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 514,
      time: "2026-06-21T20:00:00Z",
      description: "EXERCISED 1 NVDA 07/17/2026 130.00 CALL",
      type: "RECEIVE_AND_DELIVER",
      legs: [
        { instrument: call130, amount: -1, price: 0, positionEffect: "AUTOMATIC" },
        { instrument: equityInstrument("NVDA"), amount: 100, price: 130, positionEffect: "AUTOMATIC" },
      ],
    }),
    transaction({
      activityId: 515,
      time: "2026-06-02T16:00:00Z",
      orderId: 513,
      legs: [{ instrument: call140, amount: -1, price: 0.4, positionEffect: "UNKNOWN" }],
    }),
    transaction({
      activityId: 516,
      time: "2026-06-01T14:00:00Z",
      orderId: 509,
      accountNumber: ACCOUNT_B,
      legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: -1, price: 1.5, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 517,
      time: "2026-06-01T15:00:00Z",
      orderId: 510,
      accountNumber: ACCOUNT_B,
      legs: [{ instrument: optionInstrument(NVDA_JUL_CALL_100), amount: 1, price: 0.4, positionEffect: "CLOSING" }],
    }),
    transaction({
      activityId: 518,
      time: "2026-06-01T14:10:00Z",
      orderId: 514,
      accountNumber: ACCOUNT_B,
      legs: [{ instrument: equityInstrument("AMZN"), amount: 10, price: 100, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 519,
      time: "2026-06-01T16:00:00Z",
      orderId: 515,
      accountNumber: ACCOUNT_B,
      legs: [{ instrument: equityInstrument("AMZN"), amount: -10, price: 110, positionEffect: "CLOSING" }],
    }),
  ];
}
