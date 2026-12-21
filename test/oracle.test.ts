import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Decimal,
  DeclarationKind,
  Order,
  PositionBook,
  SubdivisionDeclaration,
  type LegRef,
} from "../src/index.ts";
import { Stock } from "../src/index.ts";
import { equityInstrument, flattenFills, optionInstrument, transaction, type OptionTerms, type TradeBatch } from "./fixtures.ts";
import { assertBookInvariants, bookFrom, fillId } from "./helpers.ts";

const AS_OF = "2026-12-01T00:00:00Z";
const DECLARED = "2026-11-01T00:00:00Z";

interface ExpectedIntent {
  readonly type: string;
  readonly state: string;
  readonly closeReason: string | null;
  readonly openQuantity: string;
  readonly realizedGross: string | null;
}

interface BlockOracle {
  readonly id: string;
  readonly fillIds: ReadonlySet<string>;
  readonly expectedIntents: ExpectedIntent[];
  readonly expectedUnmatched: string[];
  readonly matchLegs: readonly LegRef[];
}

interface BuiltBlock {
  readonly oracle: BlockOracle;
  readonly transactions: TradeBatch[];
  readonly orders?: readonly Order[];
}

describe("scenario oracle", () => {
  it("matches independent blocks on 300 seeded tapes", { timeout: 120_000 }, () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      try {
        runOracle(seed);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`failing seed ${String(seed)}: ${detail}`);
      }
    }
  });
});

function runOracle(seed: number): void {
  const rng = mulberry32(seed);
  const ids = new IdGen(1000 + seed * 50);
  const blockCount = 4 + Math.floor(rng() * 5);
  const built: BuiltBlock[] = [];
  for (let index = 0; index < blockCount; index += 1) {
    built.push(randomBlock(ids, index, rng));
  }
  built.push(missingFillHold(ids, 80));
  const overlays = pickOverlays(built, ids, rng);
  const transactions = [
    ...interleave(
      built.map((block) => block.transactions),
      rng,
    ),
    ...overlays.extraBlocks.flatMap((block) => block.transactions),
  ];
  const orders = [...built, ...overlays.extraBlocks].flatMap((block) => block.orders ?? []);
  const book = bookFrom(transactions, orders);
  for (const match of overlays.matches) {
    book.manualMatch({ legs: match.legs, target: match.target, declaredAt: DECLARED });
  }
  let snapshot;
  try {
    snapshot = book.derive(AS_OF);
  } catch (error) {
    throw new Error(`derive threw ${error instanceof Error ? error.message : String(error)}`);
  }
  const fills = flattenFills(transactions);
  const subdivisions = book.storedDeclarations().filter(
    (row): row is SubdivisionDeclaration => row.kind === DeclarationKind.Subdivision,
  );
  assertBookInvariants(fills, snapshot, subdivisions);
  for (const block of [...built, ...overlays.extraBlocks]) {
    assertBlock(snapshot, overlays.rewrite.get(block.oracle.id) ?? block.oracle);
  }
}

function assertBlock(
  snapshot: ReturnType<PositionBook["derive"]>,
  oracle: BlockOracle,
): void {
  const intents = snapshot.intents.filter((intent) =>
    [...intent.openingLegs, ...intent.closingLegs, ...intent.pendingCloses].some((leg) =>
      oracle.fillIds.has(leg.fill.id),
    ),
  );
  const actualIntents = intents
    .map((intent) => ({
      type: intent.type,
      state: intent.state,
      closeReason: intent.closeReason,
      openQuantity: intent.openQuantity.toString(),
      realizedGross: intent.realizedPnl ? intent.realizedPnl.gross.amount.toString() : null,
    }))
    .sort(compareIntent);
  const expectedIntents = [...oracle.expectedIntents].sort(compareIntent);
  assert.deepEqual(actualIntents, expectedIntents, `intents for ${oracle.id}`);
  const unmatched = snapshot.unmatched
    .filter((row) => oracle.fillIds.has(row.fillId))
    .map((row) => row.reason)
    .sort();
  const expectedUnmatched = [...oracle.expectedUnmatched].sort();
  assert.deepEqual(unmatched, expectedUnmatched, `unmatched for ${oracle.id}`);
}

function compareIntent(left: ExpectedIntent, right: ExpectedIntent): number {
  return `${left.type}|${left.state}|${left.closeReason ?? ""}|${left.openQuantity}|${left.realizedGross ?? ""}`.localeCompare(
    `${right.type}|${right.state}|${right.closeReason ?? ""}|${right.openQuantity}|${right.realizedGross ?? ""}`,
  );
}

function randomBlock(ids: IdGen, index: number, rng: () => number): BuiltBlock {
  const kinds = [
    stoBtc,
    btoStc,
    stockRound,
    putAssign,
    callAssignOneLot,
    worthlessExp,
    partialClose,
    overClose,
    closeNoOpen,
    scaleIn,
    unknownEffect,
    longExpiry,
    multiLotSale,
    assignWrongShares,
  ] as const;
  const kind = kinds[Math.floor(rng() * kinds.length)] ?? stoBtc;
  return kind(ids, index);
}

function pickOverlays(
  built: readonly BuiltBlock[],
  ids: IdGen,
  rng: () => number,
): {
  extraBlocks: BuiltBlock[];
  matches: { legs: readonly LegRef[]; target: { kind: "closed-intent" | "open-intent" } }[];
  rewrite: Map<string, BlockOracle>;
} {
  const extraBlocks: BuiltBlock[] = [];
  const matches: { legs: readonly LegRef[]; target: { kind: "closed-intent" | "open-intent" } }[] =
    [];
  const rewrite = new Map<string, BlockOracle>();
  const overlap = overlappingHandBuilt(ids);
  extraBlocks.push(overlap.block);
  matches.push(...overlap.matches);

  const handled = built.filter(
    (block) =>
      block.oracle.matchLegs.length >= 2 && !block.oracle.id.startsWith("call-one-lot-"),
  );
  if (handled.length >= 2 && rng() < 0.5) {
    const target = handled[Math.floor(rng() * handled.length)];
    if (target) {
      matches.push({ legs: target.oracle.matchLegs, target: { kind: "closed-intent" } });
      rewrite.set(target.oracle.id, withManualClose(target.oracle));
    }
  }

  const dayOne = built.find((block) => block.oracle.id.startsWith("sto-btc-"));
  if (dayOne && !rewrite.has(dayOne.oracle.id) && rng() < 0.4) {
    const extra = insideWindowHandClose(ids, dayOne);
    const extraOpen = extra.transactions[0];
    const extraClose = extra.transactions[1];
    if (extraOpen && extraClose) {
      dayOne.transactions.splice(1, 0, extraOpen);
      extraBlocks.push({ transactions: [extraClose], oracle: extra.oracle });
      matches.push({ legs: extra.oracle.matchLegs, target: { kind: "closed-intent" } });
      rewrite.set(dayOne.oracle.id, {
        ...dayOne.oracle,
        expectedIntents: [
          {
            type: "short-option",
            state: "open",
            closeReason: null,
            openQuantity: "1",
            realizedGross: null,
          },
        ],
        expectedUnmatched: ["ambiguous-close"],
      });
    }
  }

  if (dayOne && rng() < 0.4) {
    const extra = dayTwoOpen(ids, dayOne, "opt");
    extraBlocks.push(extra);
    matches.push({ legs: extra.oracle.matchLegs, target: { kind: "open-intent" } });
  }
  const dayOneStock = built.find((block) => block.oracle.id.startsWith("stock-round-"));
  if (dayOneStock && rng() < 0.3) {
    const extra = dayTwoOpen(ids, dayOneStock, "stk");
    extraBlocks.push(extra);
    matches.push({ legs: extra.oracle.matchLegs, target: { kind: "open-intent" } });
  }

  if (dayOne && rng() < 0.35) {
    addStraddle(dayOne, "short", ids, extraBlocks, matches, rewrite);
  }
  const dayOneLong = built.find((block) => block.oracle.id.startsWith("bto-stc-"));
  if (dayOneLong && rng() < 0.35) {
    addStraddle(dayOneLong, "long", ids, extraBlocks, matches, rewrite);
  }
  if (dayOneStock && rng() < 0.35) {
    addStraddle(dayOneStock, "stock", ids, extraBlocks, matches, rewrite);
  }

  const call = built.find((block) => block.oracle.id.startsWith("call-one-lot-"));
  if (call && rng() < 0.45) {
    if (rng() < 0.5) {
      matches.push({ legs: call.oracle.matchLegs, target: { kind: "closed-intent" } });
      rewrite.set(call.oracle.id, withManualStock(call.oracle));
    } else {
      const extra = spanLotsOnCall(ids, call);
      call.transactions.splice(1, 0, ...extra.transactions);
      rewrite.set(call.oracle.id, {
        ...call.oracle,
        fillIds: new Set([...call.oracle.fillIds, ...extra.oracle.fillIds]),
        expectedIntents: [
          ...withSpanningShares(call.oracle).expectedIntents,
          ...extra.oracle.expectedIntents,
        ],
        expectedUnmatched: ["call-assignment-shares-across-lots"],
      });
    }
  }

  return { extraBlocks, matches, rewrite };
}

function addStraddle(
  dayOne: BuiltBlock,
  kind: "short" | "long" | "stock",
  ids: IdGen,
  extraBlocks: BuiltBlock[],
  matches: { legs: readonly LegRef[]; target: { kind: "closed-intent" | "open-intent" } }[],
  rewrite: Map<string, BlockOracle>,
): void {
  const extra = straddlingOpen(ids, dayOne, kind);
  const early = extra.transactions[0];
  const late = extra.transactions[1];
  if (!early || !late) return;
  dayOne.transactions.splice(1, 0, early);
  extraBlocks.push({ transactions: [late], oracle: extra.oracle });
  matches.push({ legs: extra.oracle.matchLegs, target: { kind: "open-intent" } });
  if (rewrite.has(dayOne.oracle.id)) return;
  const type = kind === "stock" ? "long-stock" : kind === "short" ? "short-option" : "long-option";
  rewrite.set(dayOne.oracle.id, {
    ...dayOne.oracle,
    expectedIntents: [
      {
        type,
        state: "open",
        closeReason: null,
        openQuantity: kind === "stock" ? "100" : "1",
        realizedGross: null,
      },
    ],
    expectedUnmatched: [kind === "stock" ? "multi-lot-stock-sale" : "ambiguous-close"],
  });
}

/**
 * Hand-written straddling overlay. The early buy or sale is spliced into the
 * day-one queue so tape order puts it between that block's open and its close.
 * The other opening leg stays on the next calendar day, after the close.
 * Expected rows below are written out, not taken from a matcher result.
 */
function straddlingOpen(ids: IdGen, dayOne: BuiltBlock, kind: "short" | "long" | "stock"): BuiltBlock {
  const sample = dayOne.transactions[0];
  assert.ok(sample);
  const account = sample.accountNumber ?? "000000080001";
  const instrument =
    kind === "stock"
      ? equityInstrument(symbolOf(sample))
      : optionInstrument(termsOf(sample, "CALL"));
  const early = ids.next();
  const late = ids.next();
  const earlyAmount = kind === "stock" ? 40 : kind === "short" ? -1 : 1;
  const lateAmount = kind === "stock" ? 60 : kind === "short" ? -1 : 1;
  const transactions = [
    transaction({
      activityId: early,
      time: "2026-06-01T14:30:00Z",
      orderId: early,
      accountNumber: account,
      legs: [{ instrument, amount: earlyAmount, price: 1, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: late,
      time: "2026-06-03T16:00:00Z",
      orderId: late,
      accountNumber: account,
      legs: [{ instrument, amount: lateAmount, price: 1, positionEffect: "OPENING" }],
    }),
  ];
  return {
    transactions,
    oracle: {
      id: `straddle-${dayOne.oracle.id}`,
      fillIds: new Set([fillId(early), fillId(late)]),
      expectedIntents: [
        {
          type: kind === "stock" ? "long-stock" : kind === "short" ? "short-option" : "long-option",
          state: "open",
          closeReason: null,
          openQuantity: kind === "stock" ? "100" : "2",
          realizedGross: null,
        },
      ],
      expectedUnmatched: [],
      matchLegs: [
        { fillId: fillId(early), partId: null },
        { fillId: fillId(late), partId: null },
      ],
    },
  };
}

function withManualClose(oracle: BlockOracle): BlockOracle {
  return {
    ...oracle,
    expectedIntents: oracle.expectedIntents.map((intent) =>
      intent.closeReason === "full-match" ? { ...intent, closeReason: "manual-match" } : intent,
    ),
  };
}

function withManualStock(oracle: BlockOracle): BlockOracle {
  return {
    ...oracle,
    expectedIntents: oracle.expectedIntents.map((intent) =>
      intent.type === "long-stock" && intent.closeReason === "full-match"
        ? { ...intent, closeReason: "manual-match" }
        : intent,
    ),
  };
}

function withSpanningShares(oracle: BlockOracle): BlockOracle {
  return {
    ...oracle,
    expectedIntents: oracle.expectedIntents.map((intent) =>
      intent.type === "long-stock"
        ? { ...intent, state: "open", closeReason: null, realizedGross: null }
        : intent,
    ),
  };
}

function insideWindowHandClose(ids: IdGen, dayOne: BuiltBlock): BuiltBlock {
  const sample = dayOne.transactions[0];
  assert.ok(sample);
  const account = sample.accountNumber ?? "000000080001";
  const instrument = optionInstrument(termsOf(sample, "CALL"));
  const extraOpen = ids.next();
  const extraClose = ids.next();
  const transactions = [
    transaction({
      activityId: extraOpen,
      time: "2026-06-01T14:02:00Z",
      orderId: extraOpen,
      accountNumber: account,
      legs: [{ instrument, amount: -1, price: 1.5, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: extraClose,
      time: "2026-06-03T16:00:00Z",
      orderId: extraClose,
      accountNumber: account,
      legs: [{ instrument, amount: 1, price: 0.4, positionEffect: "CLOSING" }],
    }),
  ];
  return {
    transactions,
    oracle: {
      id: `inside-${dayOne.oracle.id}`,
      fillIds: new Set([fillId(extraOpen), fillId(extraClose)]),
      expectedIntents: [
        {
          type: "short-option",
          state: "closed",
          closeReason: "manual-match",
          openQuantity: "1",
          realizedGross: "110",
        },
      ],
      expectedUnmatched: [],
      matchLegs: [
        { fillId: fillId(extraOpen), partId: null },
        { fillId: fillId(extraClose), partId: null },
      ],
    },
  };
}

function dayTwoOpen(ids: IdGen, dayOne: BuiltBlock, kind: "opt" | "stk"): BuiltBlock {
  const sample = dayOne.transactions[0];
  assert.ok(sample);
  const account = sample.accountNumber ?? "000000080001";
  const instrument =
    kind === "stk"
      ? equityInstrument(symbolOf(sample))
      : optionInstrument(termsOf(sample, "CALL"));
  const a = ids.next();
  const b = ids.next();
  const amountA = kind === "stk" ? 40 : -3;
  const amountB = kind === "stk" ? 60 : -2;
  const transactions = [
    transaction({
      activityId: a,
      time: "2026-06-02T14:00:00Z",
      orderId: a,
      accountNumber: account,
      legs: [{ instrument, amount: amountA, price: 1, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: b,
      time: "2026-06-02T14:05:00Z",
      orderId: b,
      accountNumber: account,
      legs: [{ instrument, amount: amountB, price: 1, positionEffect: "OPENING" }],
    }),
  ];
  const fillIds = new Set([fillId(a), fillId(b)]);
  return {
    transactions,
    oracle: {
      id: `day2-${dayOne.oracle.id}`,
      fillIds,
      expectedIntents: [
        {
          type: kind === "stk" ? "long-stock" : "short-option",
          state: "open",
          closeReason: null,
          openQuantity: kind === "stk" ? "100" : "5",
          realizedGross: null,
        },
      ],
      expectedUnmatched: [],
      matchLegs: [
        { fillId: fillId(a), partId: null },
        { fillId: fillId(b), partId: null },
      ],
    },
  };
}

function spanLotsOnCall(ids: IdGen, call: BuiltBlock): BuiltBlock {
  const sample = call.transactions[0];
  assert.ok(sample);
  const account = sample.accountNumber ?? "000000080001";
  const stock = equityInstrument(symbolOf(sample));
  const put = optionInstrument(termsOf(sample, "PUT"));
  const sto = ids.next();
  const assign = ids.next();
  const transactions = [
    transaction({
      activityId: sto,
      time: "2026-06-01T13:30:00Z",
      orderId: sto,
      accountNumber: account,
      legs: [{ instrument: put, amount: -1, price: 1.2, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: assign,
      time: "2026-06-20T19:00:00Z",
      description: `ASSIGNED 1 ${symbolOf(sample)} 07/17/2026 100.00 PUT`,
      type: "RECEIVE_AND_DELIVER",
      accountNumber: account,
      legs: [
        { instrument: put, amount: 1, price: 0, positionEffect: "AUTOMATIC" },
        { instrument: stock, amount: 100, price: 100, positionEffect: "AUTOMATIC" },
      ],
    }),
  ];
  return {
    transactions,
    oracle: {
      id: `span-${call.oracle.id}`,
      fillIds: new Set([fillId(sto), fillId(assign), fillId(assign, 1)]),
      expectedIntents: [
        {
          type: "short-option",
          state: "closed",
          closeReason: "assignment",
          openQuantity: "1",
          realizedGross: "120",
        },
        {
          type: "long-stock",
          state: "open",
          closeReason: null,
          openQuantity: "100",
          realizedGross: null,
        },
      ],
      expectedUnmatched: [],
      matchLegs: [],
    },
  };
}

function stoBtc(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const opt = optionInstrument(contractOf(index, "CALL"));
  const open = ids.next();
  const close = ids.next();
  return roundTrip(
    `sto-btc-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: close,
        time: "2026-06-01T15:00:00Z",
        orderId: close,
        accountNumber: account,
        legs: [{ instrument: opt, amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ],
    [
      {
        type: "short-option",
        state: "closed",
        closeReason: "full-match",
        openQuantity: "1",
        realizedGross: "110",
      },
    ],
    [],
    [
      { fillId: fillId(open), partId: null },
      { fillId: fillId(close), partId: null },
    ],
  );
}

function btoStc(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const opt = optionInstrument(contractOf(index, "CALL"));
  const open = ids.next();
  const close = ids.next();
  return roundTrip(
    `bto-stc-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: opt, amount: 1, price: 2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: close,
        time: "2026-06-01T15:00:00Z",
        orderId: close,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -1, price: 3.5, positionEffect: "CLOSING" }],
      }),
    ],
    [
      {
        type: "long-option",
        state: "closed",
        closeReason: "full-match",
        openQuantity: "1",
        realizedGross: "150",
      },
    ],
    [],
    [
      { fillId: fillId(open), partId: null },
      { fillId: fillId(close), partId: null },
    ],
  );
}

function stockRound(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const stock = equityInstrument(stockOf(index));
  const open = ids.next();
  const close = ids.next();
  return roundTrip(
    `stock-round-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: stock, amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: close,
        time: "2026-06-01T15:00:00Z",
        orderId: close,
        accountNumber: account,
        legs: [{ instrument: stock, amount: -100, price: 110, positionEffect: "CLOSING" }],
      }),
    ],
    [
      {
        type: "long-stock",
        state: "closed",
        closeReason: "full-match",
        openQuantity: "100",
        realizedGross: "2000",
      },
    ],
    [],
    [
      { fillId: fillId(open), partId: null },
      { fillId: fillId(close), partId: null },
    ],
  );
}

function putAssign(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const put = optionInstrument(contractOf(index, "PUT"));
  const stock = equityInstrument(stockOf(index));
  const open = ids.next();
  const assign = ids.next();
  return roundTrip(
    `put-assign-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: put, amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: assign,
        time: "2026-06-20T20:00:00Z",
        description: `ASSIGNED 1 ${stockOf(index)} 07/17/2026 100.00 PUT`,
        type: "RECEIVE_AND_DELIVER",
        accountNumber: account,
        legs: [
          { instrument: put, amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: stock, amount: 100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ],
    [
      {
        type: "short-option",
        state: "closed",
        closeReason: "assignment",
        openQuantity: "1",
        realizedGross: "150",
      },
      {
        type: "long-stock",
        state: "open",
        closeReason: null,
        openQuantity: "100",
        realizedGross: null,
      },
    ],
    [],
    [],
  );
}

function callAssignOneLot(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const call = optionInstrument(contractOf(index, "CALL"));
  const stock = equityInstrument(stockOf(index));
  const buy = ids.next();
  const sto = ids.next();
  const assign = ids.next();
  return roundTrip(
    `call-one-lot-${String(index)}`,
    [
      transaction({
        activityId: buy,
        time: "2026-06-01T13:00:00Z",
        orderId: buy,
        accountNumber: account,
        legs: [{ instrument: stock, amount: 100, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: sto,
        time: "2026-06-01T14:00:00Z",
        orderId: sto,
        accountNumber: account,
        legs: [{ instrument: call, amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: assign,
        time: "2026-06-20T20:00:00Z",
        description: `ASSIGNED 1 ${stockOf(index)} 07/17/2026 100.00 CALL`,
        type: "RECEIVE_AND_DELIVER",
        accountNumber: account,
        legs: [
          { instrument: call, amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: stock, amount: -100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ],
    [
      {
        type: "short-option",
        state: "closed",
        closeReason: "assignment",
        openQuantity: "1",
        realizedGross: "150",
      },
      {
        type: "long-stock",
        state: "closed",
        closeReason: "full-match",
        openQuantity: "100",
        realizedGross: "1000",
      },
    ],
    [],
    [
      { fillId: fillId(buy), partId: null },
      { fillId: fillId(assign, 1), partId: null },
    ],
  );
}

function worthlessExp(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const call = optionInstrument(contractOf(index, "CALL"));
  const open = ids.next();
  const exp = ids.next();
  return roundTrip(
    `worthless-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: call, amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: exp,
        time: "2026-07-18T02:00:00Z",
        description: "EXPIRED WORTHLESS",
        type: "RECEIVE_AND_DELIVER",
        accountNumber: account,
        legs: [{ instrument: call, amount: 1, price: 0, positionEffect: "AUTOMATIC" }],
      }),
    ],
    [
      {
        type: "short-option",
        state: "closed",
        closeReason: "worthless-expiration",
        openQuantity: "1",
        realizedGross: "150",
      },
    ],
    [],
    [],
  );
}

function partialClose(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const opt = optionInstrument(contractOf(index, "CALL"));
  const open = ids.next();
  const close = ids.next();
  return roundTrip(
    `partial-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -5, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: close,
        time: "2026-06-01T15:00:00Z",
        orderId: close,
        accountNumber: account,
        legs: [{ instrument: opt, amount: 2, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ],
    [
      {
        type: "short-option",
        state: "open",
        closeReason: null,
        openQuantity: "5",
        realizedGross: null,
      },
    ],
    ["partial-close"],
    [],
  );
}

function overClose(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const opt = optionInstrument(contractOf(index, "CALL"));
  const open = ids.next();
  const close = ids.next();
  return roundTrip(
    `over-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -2, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: close,
        time: "2026-06-01T15:00:00Z",
        orderId: close,
        accountNumber: account,
        legs: [{ instrument: opt, amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ],
    [
      {
        type: "short-option",
        state: "open",
        closeReason: null,
        openQuantity: "2",
        realizedGross: null,
      },
    ],
    ["over-close"],
    [],
  );
}

function closeNoOpen(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const opt = optionInstrument(contractOf(index, "CALL"));
  const close = ids.next();
  return roundTrip(
    `no-open-${String(index)}`,
    [
      transaction({
        activityId: close,
        time: "2026-06-01T15:00:00Z",
        orderId: close,
        accountNumber: account,
        legs: [{ instrument: opt, amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ],
    [],
    ["close-with-no-open"],
    [],
  );
}

function scaleIn(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const opt = optionInstrument(contractOf(index, "CALL"));
  const open = ids.next();
  const extra = ids.next();
  return roundTrip(
    `scale-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -1, price: 1, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: extra,
        time: "2026-06-01T14:05:00Z",
        orderId: extra,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -1, price: 2, positionEffect: "OPENING" }],
      }),
    ],
    [
      {
        type: "short-option",
        state: "open",
        closeReason: null,
        openQuantity: "1",
        realizedGross: null,
      },
    ],
    ["scale-in"],
    [],
  );
}

function unknownEffect(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const opt = optionInstrument(contractOf(index, "CALL"));
  const open = ids.next();
  return roundTrip(
    `unknown-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -1, price: 0.4, positionEffect: "UNKNOWN" }],
      }),
    ],
    [],
    ["unknown-effect"],
    [],
  );
}

function longExpiry(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const call = optionInstrument(contractOf(index, "CALL"));
  const open = ids.next();
  const exp = ids.next();
  return roundTrip(
    `long-exp-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: call, amount: 1, price: 3, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: exp,
        time: "2026-07-18T02:00:00Z",
        description: "EXPIRED WORTHLESS",
        type: "RECEIVE_AND_DELIVER",
        accountNumber: account,
        legs: [{ instrument: call, amount: -1, price: 0, positionEffect: "AUTOMATIC" }],
      }),
    ],
    [
      {
        type: "long-option",
        state: "closed",
        closeReason: "worthless-expiration",
        openQuantity: "1",
        realizedGross: "-300",
      },
    ],
    [],
    [],
  );
}

function multiLotSale(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const put = optionInstrument(contractOf(index, "PUT"));
  const stock = equityInstrument(stockOf(index));
  const buy = ids.next();
  const sto = ids.next();
  const assign = ids.next();
  const sale = ids.next();
  return roundTrip(
    `multi-lot-${String(index)}`,
    [
      transaction({
        activityId: buy,
        time: "2026-06-01T13:00:00Z",
        orderId: buy,
        accountNumber: account,
        legs: [{ instrument: stock, amount: 40, price: 90, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: sto,
        time: "2026-06-01T14:00:00Z",
        orderId: sto,
        accountNumber: account,
        legs: [{ instrument: put, amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: assign,
        time: "2026-06-20T20:00:00Z",
        description: `ASSIGNED 1 ${stockOf(index)} 07/17/2026 100.00 PUT`,
        type: "RECEIVE_AND_DELIVER",
        accountNumber: account,
        legs: [
          { instrument: put, amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: stock, amount: 100, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
      transaction({
        activityId: sale,
        time: "2026-06-21T15:00:00Z",
        orderId: sale,
        accountNumber: account,
        legs: [{ instrument: stock, amount: -40, price: 120, positionEffect: "CLOSING" }],
      }),
    ],
    [
      {
        type: "short-option",
        state: "closed",
        closeReason: "assignment",
        openQuantity: "1",
        realizedGross: "150",
      },
      {
        type: "long-stock",
        state: "open",
        closeReason: null,
        openQuantity: "40",
        realizedGross: null,
      },
      {
        type: "long-stock",
        state: "open",
        closeReason: null,
        openQuantity: "100",
        realizedGross: null,
      },
    ],
    ["multi-lot-stock-sale"],
    [],
  );
}

function assignWrongShares(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const put = optionInstrument(contractOf(index, "PUT"));
  const stock = equityInstrument(stockOf(index));
  const open = ids.next();
  const assign = ids.next();
  return roundTrip(
    `wrong-shares-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: put, amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: assign,
        time: "2026-06-20T20:00:00Z",
        description: `ASSIGNED 1 ${stockOf(index)} 07/17/2026 100.00 PUT`,
        type: "RECEIVE_AND_DELIVER",
        accountNumber: account,
        legs: [
          { instrument: put, amount: 1, price: 0, positionEffect: "AUTOMATIC" },
          { instrument: stock, amount: 50, price: 100, positionEffect: "AUTOMATIC" },
        ],
      }),
    ],
    [
      {
        type: "short-option",
        state: "open",
        closeReason: null,
        openQuantity: "1",
        realizedGross: null,
      },
    ],
    ["assignment-conditions-failed", "assignment-conditions-failed"],
    [],
  );
}

/**
 * An order reports more filled quantity than its tape, so the STO+BTC on
 * that order is held. A later STO+BTC on other orders is an ordinary cycle
 * on the same contract. `runOracle` runs the book invariants on the result.
 */
function missingFillHold(ids: IdGen, index: number): BuiltBlock {
  const account = accountOf(index);
  const opt = optionInstrument(contractOf(index, "CALL"));
  const open = ids.next();
  const close = ids.next();
  const laterOpen = ids.next();
  const laterClose = ids.next();
  const built = roundTrip(
    `missing-hold-${String(index)}`,
    [
      transaction({
        activityId: open,
        time: "2026-06-01T14:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: close,
        time: "2026-06-01T15:00:00Z",
        orderId: open,
        accountNumber: account,
        legs: [{ instrument: opt, amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: laterOpen,
        time: "2026-06-02T14:00:00Z",
        orderId: laterOpen,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -1, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: laterClose,
        time: "2026-06-02T15:00:00Z",
        orderId: laterClose,
        accountNumber: account,
        legs: [{ instrument: opt, amount: 1, price: 0.4, positionEffect: "CLOSING" }],
      }),
    ],
    [
      {
        type: "short-option",
        state: "open",
        closeReason: null,
        openQuantity: "1",
        realizedGross: null,
      },
      {
        type: "short-option",
        state: "closed",
        closeReason: "full-match",
        openQuantity: "1",
        realizedGross: "110",
      },
    ],
    [],
    [],
  );
  return {
    ...built,
    orders: [new Order(String(open), "FILLED", Decimal.parse("3"), null)],
  };
}

/**
 * Overlapping cycles on one contract, through a hand-built intent. Times
 * below are the tape: this block is appended after interleave, so the
 * clock is not rewritten. Expected rows are written from the walk, not
 * copied from a matcher result.
 *
 * STO 5 at 09:00 is hand-closed by BTC 5 at 12:00. STO 5 at 10:00 is its
 * own open intent. STO 5 at 09:30 sees only the 09:00 short, so it is a
 * scale-in. BTC 2 at 10:30 sees both the still-open 09:00 short and the
 * hand-built 10:00 short, so it is an ambiguous close. BTC 3 at 15:00 sees
 * only the hand-built short and is smaller, so it is a partial close.
 * 2 + 3 equals that survivor's 5. The guard leaves the three labels as
 * they are.
 */
function overlappingHandBuilt(ids: IdGen): {
  readonly block: BuiltBlock;
  readonly matches: readonly {
    readonly legs: readonly LegRef[];
    readonly target: { readonly kind: "open-intent" | "closed-intent" };
  }[];
} {
  const account = accountOf(91);
  const opt = optionInstrument(contractOf(91, "CALL"));
  const stoEarly = ids.next();
  const scale = ids.next();
  const stoHand = ids.next();
  const btcWhileBoth = ids.next();
  const btcHandClose = ids.next();
  const btcPartial = ids.next();
  const leg = (activityId: number): LegRef => ({ fillId: fillId(activityId), partId: null });
  const block = roundTrip(
    "overlap-hand-built",
    [
      transaction({
        activityId: stoEarly,
        time: "2026-06-01T09:00:00Z",
        orderId: stoEarly,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -5, price: 1.5, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: scale,
        time: "2026-06-01T09:30:00Z",
        orderId: scale,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -5, price: 1.4, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: stoHand,
        time: "2026-06-01T10:00:00Z",
        orderId: stoHand,
        accountNumber: account,
        legs: [{ instrument: opt, amount: -5, price: 1.2, positionEffect: "OPENING" }],
      }),
      transaction({
        activityId: btcWhileBoth,
        time: "2026-06-01T10:30:00Z",
        orderId: btcWhileBoth,
        accountNumber: account,
        legs: [{ instrument: opt, amount: 2, price: 0.5, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: btcHandClose,
        time: "2026-06-01T12:00:00Z",
        orderId: btcHandClose,
        accountNumber: account,
        legs: [{ instrument: opt, amount: 5, price: 0.4, positionEffect: "CLOSING" }],
      }),
      transaction({
        activityId: btcPartial,
        time: "2026-06-01T15:00:00Z",
        orderId: btcPartial,
        accountNumber: account,
        legs: [{ instrument: opt, amount: 3, price: 0.3, positionEffect: "CLOSING" }],
      }),
    ],
    [
      {
        type: "short-option",
        state: "closed",
        closeReason: "manual-match",
        openQuantity: "5",
        realizedGross: "550",
      },
      {
        type: "short-option",
        state: "open",
        closeReason: null,
        openQuantity: "5",
        realizedGross: null,
      },
    ],
    ["scale-in", "ambiguous-close", "partial-close"],
    [],
  );
  return {
    block,
    matches: [
      { legs: [leg(stoHand)], target: { kind: "open-intent" } },
      {
        legs: [leg(stoEarly), leg(btcHandClose)],
        target: { kind: "closed-intent" },
      },
    ],
  };
}

function roundTrip(
  id: string,
  transactions: TradeBatch[],
  expectedIntents: ExpectedIntent[],
  expectedUnmatched: string[],
  matchLegs: readonly LegRef[],
): BuiltBlock {
  const fillIds = new Set<string>();
  for (const row of transactions) {
    for (const fill of row.fills) fillIds.add(fill.id);
  }
  return {
    transactions,
    oracle: { id, fillIds, expectedIntents, expectedUnmatched, matchLegs },
  };
}

function interleave(
  groups: readonly (readonly TradeBatch[])[],
  rng: () => number,
): TradeBatch[] {
  const queues = groups.map((group) => [...group]);
  const order: TradeBatch[] = [];
  while (queues.some((queue) => queue.length > 0)) {
    const available = queues
      .map((queue, index) => (queue.length > 0 ? index : -1))
      .filter((index) => index >= 0);
    const pick = available[Math.floor(rng() * available.length)];
    if (pick === undefined) break;
    const next = queues[pick]?.shift();
    if (next) order.push(next);
  }
  return order.map((row, index) => withTime(row, index));
}

function withTime(row: TradeBatch, index: number): TradeBatch {
  const minutes = index % 60;
  const hours = 14 + Math.floor(index / 60);
  const day = 1 + Math.floor(hours / 24);
  const hour = hours % 24;
  const time = `2026-06-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00Z`;
  return transaction({ ...row.spec, time });
}

function accountOf(index: number): string {
  return `00000008${String(index).padStart(4, "0")}`;
}

function stockOf(index: number): string {
  return `S${String(index).padStart(3, "0")}`;
}

function contractOf(index: number, right: "CALL" | "PUT"): OptionTerms {
  return {
    underlying: stockOf(index),
    right,
    expiration: "2026-07-17",
    strike: 100,
  };
}

function symbolOf(row: TradeBatch): string {
  const instrument = row.fills[0]?.instrument;
  if (!instrument) return "S000";
  if (instrument instanceof Stock) return instrument.symbol;
  return instrument.underlying;
}

function termsOf(row: TradeBatch, right: "CALL" | "PUT"): OptionTerms {
  return {
    underlying: symbolOf(row),
    right,
    expiration: "2026-07-17",
    strike: 100,
  };
}

class IdGen {
  private current: number;
  constructor(start: number) {
    this.current = start;
  }
  next(): number {
    this.current += 1;
    return this.current;
  }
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
