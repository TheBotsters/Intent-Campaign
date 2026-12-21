import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CalendarDate,
  Instant,
  PnlBook,
  QuoteBook,
  ReportingWindow,
  RollDeclaration,
  SessionCloseBook,
  SettlementPolicy,
  applyLotAction,
  buildPnlReport,
  closeNeeds,
  loadDeskFromFills,
  lotCandidates,
  serializeResolutions,
  type Completeness,
  type DeskAccount,
  type Fill,
  type LoadedDesk,
  type PnlReport,
} from "../src/index.ts";
import {
  ACCOUNT,
  ACCOUNT_B,
  equityInstrument,
  flattenFills,
  optionInstrument,
  transaction,
  type OptionTerms,
  type TradeBatch,
} from "./fixtures.ts";

/** Monday 2026-12-14 12:00 PST. */
const NOW_MS = Instant.parse("2026-12-14T20:00:00Z").epochNumber;
const LOOKBACK_MS = 364 * 86_400_000;
const MASK_A = "••••9001";
const MASK_B = "••••9002";
const FEE = [{ feeType: "COMMISSION", cost: -0.65 }];
const SPY_CALL: OptionTerms = { underlying: "SPY", right: "CALL", expiration: "2027-01-15", strike: 700, symbol: "SPY   270115C00700000" };
const SPY_PUT_A: OptionTerms = { underlying: "SPY", right: "PUT", expiration: "2026-12-18", strike: 600, symbol: "SPY   261218P00600000" };
const SPY_PUT_B: OptionTerms = { underlying: "SPY", right: "PUT", expiration: "2027-01-15", strike: 600, symbol: "SPY   270115P00600000" };
const NVDA_PUT: OptionTerms = { underlying: "NVDA", right: "PUT", expiration: "2026-12-11", strike: 100, symbol: "NVDA  261211P00100000" };
const NVDA_CALL_LONG: OptionTerms = { underlying: "NVDA", right: "CALL", expiration: "2026-12-11", strike: 130, symbol: "NVDA  261211C00130000" };
const SPXW_CALL: OptionTerms = { underlying: "$SPX", right: "CALL", expiration: "2026-12-11", strike: 6000, symbol: "SPXW  261211C06000000" };
const SPXW_PUT: OptionTerms = { underlying: "$SPX", right: "PUT", expiration: "2026-12-11", strike: 5900, symbol: "SPXW  261211P05900000" };
const SPX_MONTHLY: OptionTerms = { underlying: "$SPX", right: "CALL", expiration: "2026-12-11", strike: 6000, symbol: "SPX   261211C06000000" };
const FRIDAY_CLOSE = "2026-12-11T21:00:00Z";

const COMPLETE: Completeness = {
  state: "complete",
  unreadSpans: [],
  unreadDays: 0,
  gapBeforeWindow: false,
  untrustedSpans: [],
};

function deskAccount(hash: string, mask: string, completeness: Completeness = COMPLETE): DeskAccount {
  return {
    accountHash: hash,
    mask,
    lastSyncMs: NOW_MS,
    completeness: () => completeness,
  };
}

interface ReportOpts {
  fills?: readonly Fill[];
  batches?: readonly TradeBatch[];
  declarations?: string | null;
  quotes?: QuoteBook;
  closes?: SessionCloseBook;
  kind?: "day" | "month";
  date?: string | null;
  accounts?: readonly string[] | null;
  defaultLast4?: string | null;
  nowMs?: number;
  deskAccounts?: readonly DeskAccount[];
  masks?: ReadonlyMap<string, string>;
  unverified?: ReadonlySet<string>;
}

function fillsOf(opts: ReportOpts): Fill[] {
  if (opts.fills) return [...opts.fills];
  return flattenFills(opts.batches ?? []);
}

function load(opts: ReportOpts): LoadedDesk {
  const fills = fillsOf(opts);
  const masks = opts.masks ?? new Map([[ACCOUNT, MASK_A], [ACCOUNT_B, MASK_B]]);
  const accounts = opts.deskAccounts ?? [deskAccount(ACCOUNT, MASK_A)];
  return loadDeskFromFills({
    nowMs: opts.nowMs ?? NOW_MS,
    accounts,
    unreadableLedgers: 0,
    fills,
    excluded: [],
    unverifiedActivityIds: opts.unverified ?? new Set(),
    declarations: opts.declarations ?? null,
    masks,
  });
}

function report(opts: ReportOpts): PnlReport {
  const nowMs = opts.nowMs ?? NOW_MS;
  const desk = load(opts);
  const quotes = opts.quotes ?? new QuoteBook();
  const closes = opts.closes ?? SessionCloseBook.fromParts([]);
  const asOf = Instant.fromEpochMs(nowMs);
  const book = new PnlBook(desk.snapshot, asOf, quotes, closes);
  const today = CalendarDate.parse("2026-12-14");
  const window = opts.kind === "month"
    ? ReportingWindow.month(opts.date ? CalendarDate.parse(opts.date) : today)
    : ReportingWindow.day(opts.date ? CalendarDate.parse(opts.date) : today);
  return buildPnlReport({
    nowMs,
    desk,
    book,
    window,
    accounts: opts.accounts === undefined ? null : opts.accounts === null ? null : [...opts.accounts],
    defaultLast4: opts.defaultLast4 ?? null,
    sync: null,
    lookbackMs: LOOKBACK_MS,
  });
}

const opt = (
  terms: OptionTerms,
  activityId: number,
  time: string,
  amount: number,
  price: number,
  effect: "OPENING" | "CLOSING",
  fees = FEE,
  orderId = activityId + 100,
  accountNumber = ACCOUNT,
) =>
  transaction({
    activityId,
    time,
    orderId,
    fees,
    accountNumber,
    legs: [{ instrument: optionInstrument(terms), amount, price, positionEffect: effect }],
  });

const expiration = (terms: OptionTerms, activityId: number, time: string, amount: number) =>
  transaction({
    activityId,
    time,
    description: "EXPIRED WORTHLESS",
    type: "RECEIVE_AND_DELIVER",
    legs: [{ instrument: optionInstrument(terms), amount, price: 0, positionEffect: "AUTOMATIC" }],
  });

function quotesOf(entries: Record<string, { bid: number; ask: number }>, timeMs = NOW_MS - 1000): QuoteBook {
  return QuoteBook.fromTicks(
    Object.entries(entries).map(([symbol, q]) => ({ symbol, bid: q.bid, ask: q.ask, timeMs })),
  );
}

function closesOf(symbol: string, price: number, iso: string): SessionCloseBook {
  return SessionCloseBook.fromParts([{ symbol, price, timeMs: Instant.parse(iso).epochNumber }]);
}

describe("P&L report: realized, fees, and windows", () => {
  it("books fees at close: opening fees accrue on the open intent, then land with the close", () => {
    const batches = [
      opt(SPY_CALL, 1, "2026-12-01T17:00:00Z", -1, 1.1, "OPENING"),
      opt(SPY_CALL, 2, "2026-12-08T17:00:00Z", 1, 0, "CLOSING", [{ feeType: "COMMISSION", cost: -0.5 }]),
    ];
    const dec1 = report({ batches, date: "2026-12-01" });
    assert.deepEqual(dec1.combined.totals.combined, { gross: "0", fees: "0", net: "0" });
    const dec8 = report({ batches, date: "2026-12-08" });
    assert.deepEqual(dec8.combined.totals.options, { gross: "110", fees: "1.15", net: "108.85" });
    assert.deepEqual(dec8.combined.totals.stock, { gross: "0", fees: "0", net: "0" });
    assert.equal(dec8.realized.length, 1);
    assert.equal(dec8.realized[0]?.legs[0]?.openPrice, "1.1");
    assert.equal(dec8.realized[0]?.legs[0]?.closePrice, "0");
    const month = report({ batches, kind: "month", date: "2026-12-14" });
    assert.equal(month.window.label, "2026-12");
    assert.equal(month.byDay.length, 31);
    assert.equal(month.byDay.find((d) => d.date === "2026-12-08")?.totals.combined.net, "108.85");
    assert.deepEqual(month.byUnderlying, [{ underlying: "SPY", options: "108.85", stock: "0", total: "108.85" }]);
    assert.equal(month.premiumOpened.credit, "110");
    assert.equal(month.premiumOpened.count, 1);
  });

  it("groups legs closed by one order into one row", () => {
    const batches = [
      opt(SPY_PUT_A, 1, "2026-12-01T17:00:00Z", -1, 2, "OPENING", []),
      opt(SPY_PUT_B, 2, "2026-12-01T17:00:01Z", 1, 3, "OPENING", []),
      transaction({
        activityId: 3,
        time: "2026-12-14T17:00:00Z",
        orderId: 900,
        legs: [
          { instrument: optionInstrument(SPY_PUT_A), amount: 1, price: 1, positionEffect: "CLOSING" },
          { instrument: optionInstrument(SPY_PUT_B), amount: -1, price: 3.5, positionEffect: "CLOSING" },
        ],
      }),
    ];
    const view = report({ batches });
    assert.equal(view.realized.length, 1);
    assert.equal(view.realized[0]?.orderId, "900");
    assert.equal(view.realized[0]?.legs.length, 2);
    assert.equal(view.realized[0]?.total.net, "150");
  });
});

describe("P&L report: campaigns", () => {
  const openA = opt(SPY_PUT_A, 1, "2026-11-02T17:00:00Z", -5, 2, "OPENING", []);
  const closeA = opt(SPY_PUT_A, 2, "2026-12-02T17:00:00Z", 5, 4, "CLOSING", []);
  const openB = opt(SPY_PUT_B, 3, "2026-12-02T17:00:01Z", -5, 5, "OPENING", []);
  const closeB = opt(SPY_PUT_B, 4, "2026-12-10T17:00:00Z", 5, 1, "CLOSING", []);
  const declarations = serializeResolutions([
    new RollDeclaration(["intent:1:0", "intent:3:0"], Instant.parse("2026-12-02T18:00:00Z")),
  ]);

  it("holds a closed member of an open campaign out of the headline", () => {
    const view = report({
      batches: [openA, closeA, openB],
      declarations,
      date: "2026-12-02",
      quotes: quotesOf({ "SPY   270115P00600000": { bid: 3.9, ask: 4.1 } }),
    });
    assert.equal(view.combined.totals.combined.net, "0");
    assert.equal(view.combined.heldInCampaigns.net, "-1000");
    const row = view.realized.find((g) => !g.inHeadline);
    assert.ok(row?.tags.includes("rolled"));
    assert.equal(view.campaigns.open.length, 1);
    assert.equal(view.campaigns.open[0]?.realized.net, "-1000");
    assert.equal(view.campaigns.open[0]?.openMark, "500");
    assert.equal(view.campaigns.open[0]?.total, "-500");
  });

  it("books the campaign total on the campaign close date, once", () => {
    const batches = [openA, closeA, openB, closeB];
    assert.equal(report({ batches, declarations, date: "2026-12-02" }).combined.totals.combined.net, "0");
    const closeDay = report({ batches, declarations, date: "2026-12-10" });
    assert.equal(closeDay.combined.totals.combined.net, "1000");
    assert.equal(closeDay.combined.campaignResults.net, "1000");
    assert.equal(closeDay.realized.length, 1);
    assert.equal(closeDay.realized[0]?.legs.length, 2);
    assert.equal(closeDay.campaigns.closed.length, 1);
    assert.equal(report({ batches, declarations, kind: "month", date: "2026-12-01" }).combined.totals.combined.net, "1000");
  });
});

describe("P&L report: settlement presumption", () => {
  const nvdaOpen = opt(NVDA_PUT, 1, "2026-12-01T17:00:00Z", -1, 1, "OPENING");

  it("presumes a clearly out-of-the-money equity option worthless, dated to expiration", () => {
    const closes = closesOf("NVDA", 120, FRIDAY_CLOSE);
    const presumed = report({ batches: [nvdaOpen], closes, date: "2026-12-11" });
    assert.deepEqual(presumed.combined.totals.options, { gross: "100", fees: "0.65", net: "99.35" });
    assert.ok(presumed.realized[0]?.tags.includes("presumed"));
    assert.equal(presumed.realized[0]?.legs[0]?.basis, "presumed");
    const posted = report({
      batches: [nvdaOpen, expiration(NVDA_PUT, 2, "2026-12-14T10:00:00Z", 1)],
      closes,
      date: "2026-12-11",
    });
    assert.deepEqual(posted.combined.totals.options, { gross: "100", fees: "0.65", net: "99.35" });
    assert.equal(posted.realized[0]?.legs[0]?.basis, "tape");
  });

  it("an equity option inside the buffer is pending assignment or pending exercise", () => {
    const closes = closesOf("NVDA", 100.2, FRIDAY_CLOSE);
    const view = report({ batches: [nvdaOpen], closes });
    assert.equal(view.pending.length, 1);
    assert.equal(view.pending[0]?.why, "pending-assignment");
    const longPut = report({
      batches: [opt(NVDA_PUT, 1, "2026-12-01T17:00:00Z", 1, 1, "OPENING")],
      closes,
    });
    assert.equal(longPut.pending[0]?.why, "pending-exercise");
    assert.equal(longPut.combined.totals.combined.net, "0");
  });

  it("a long option clearly out of the money is presumed expired at $0", () => {
    const view = report({
      batches: [opt(NVDA_CALL_LONG, 1, "2026-12-01T17:00:00Z", 1, 2, "OPENING")],
      closes: closesOf("NVDA", 120, FRIDAY_CLOSE),
      date: "2026-12-11",
    });
    assert.deepEqual(view.combined.totals.options, { gross: "-200", fees: "0.65", net: "-200.65" });
  });

  it("SPXW settles against the SPX close: in the money at intrinsic, out of the money at $0", () => {
    const batches = [
      opt(SPXW_CALL, 1, "2026-12-10T15:00:00Z", -1, 5, "OPENING"),
      opt(SPXW_PUT, 2, "2026-12-10T15:00:01Z", -1, 4, "OPENING"),
    ];
    const view = report({ batches, closes: closesOf("$SPX", 6050, FRIDAY_CLOSE), date: "2026-12-11" });
    assert.deepEqual(view.combined.totals.options, { gross: "-4100", fees: "1.3", net: "-4101.3" });
    const tags = view.realized.flatMap((g) => g.tags);
    assert.ok(tags.includes("cash-settled"));
  });

  it("never presumes from a missing, early, or wrong-day close; SPX monthly waits for a settlement print", () => {
    const batches = [opt(SPXW_CALL, 1, "2026-12-10T15:00:00Z", -1, 5, "OPENING")];
    const cases: [SessionCloseBook, string][] = [
      [SessionCloseBook.fromParts([]), "missing"],
      [closesOf("$SPX", 6050, "2026-12-11T20:30:00Z"), "not-yet"],
      [closesOf("$SPX", 6050, "2026-12-14T15:00:00Z"), "wrong-day"],
    ];
    for (const [closes, status] of cases) {
      const view = report({ batches, closes });
      assert.equal(view.pending[0]?.why, "awaiting-close", status);
      assert.ok(view.pending[0]?.detail.includes(status), view.pending[0]?.detail);
      assert.equal(view.combined.totals.combined.net, "0");
    }
    const monthly = report({
      batches: [opt(SPX_MONTHLY, 1, "2026-12-10T15:00:00Z", -1, 5, "OPENING")],
      closes: closesOf("$SPX", 5000, FRIDAY_CLOSE),
    });
    assert.equal(monthly.pending[0]?.why, "awaiting-settlement-print");
    const before = report({
      batches,
      closes: closesOf("$SPX", 6050, FRIDAY_CLOSE),
      date: "2026-12-11",
      nowMs: Instant.parse("2026-12-11T21:14:00Z").epochNumber,
    });
    assert.equal(before.pending.length, 0, "before 16:15 ET the option is still open");
    assert.equal(before.open.count, 1);
  });
});

describe("P&L: LIFO lot assignment", () => {
  const amznPut: OptionTerms = { underlying: "AMZN", right: "PUT", expiration: "2026-12-18", strike: 100 };
  const base = [
    transaction({
      activityId: 1,
      time: "2026-12-01T15:00:00Z",
      orderId: 10,
      legs: [{ instrument: equityInstrument("AMZN"), amount: 10, price: 100, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 2,
      time: "2026-12-01T15:05:00Z",
      orderId: 11,
      legs: [{ instrument: optionInstrument(amznPut), amount: -1, price: 1.5, positionEffect: "OPENING" }],
    }),
    transaction({
      activityId: 3,
      time: "2026-12-05T20:00:00Z",
      description: "ASSIGNED 1 AMZN 12/18/2026 100.00 PUT",
      type: "RECEIVE_AND_DELIVER",
      legs: [
        { instrument: optionInstrument(amznPut), amount: 1, price: 0, positionEffect: "AUTOMATIC" },
        { instrument: equityInstrument("AMZN"), amount: 100, price: 100, positionEffect: "AUTOMATIC" },
      ],
    }),
  ];
  const sale = (amount: number) =>
    transaction({
      activityId: 4,
      time: "2026-12-08T15:00:00Z",
      orderId: 12,
      fees: [{ feeType: "SEC_FEE", cost: -0.2 }],
      legs: [{ instrument: equityInstrument("AMZN"), amount, price: 120, positionEffect: "CLOSING" }],
    });

  it("lists open lots newest first and assigns shares as a stored manual match", () => {
    const batches = [...base, sale(-110)];
    const view = report({ batches, date: "2026-12-08" });
    assert.equal(view.unmatched.count, 1);
    const row = view.unmatched.rows[0];
    assert.equal(row?.reason, "multi-lot-stock-sale");
    assert.deepEqual(row?.actions, ["assign-lots"]);
    assert.deepEqual(row?.lotCandidates.map((c) => [c.fillId, c.shares]), [["3:1", "100"], ["1:0", "10"]]);
    assert.equal(view.unmatched.fees, "0.2");
    assert.equal(view.combined.totals.stock.net, "0");

    const desk = load({ batches });
    const unmatched = desk.snapshot.unmatched[0];
    assert.ok(unmatched);
    assert.deepEqual(
      lotCandidates(desk.snapshot, unmatched).map((c) => [c.fill.id, c.shares.toString()]),
      [["3:1", "100"], ["1:0", "10"]],
    );
    assert.throws(
      () =>
        applyLotAction(
          desk.book,
          desk.snapshot,
          { action: "assign-lots", saleFillId: "4:0", salePartId: null, lots: [{ fillId: "3:1", partId: null, shares: "100" }] },
          "2026-12-08T16:00:00Z",
        ),
      /must equal the sale/,
    );
    applyLotAction(
      desk.book,
      desk.snapshot,
      {
        action: "assign-lots",
        saleFillId: "4:0",
        salePartId: null,
        lots: [
          { fillId: "3:1", partId: null, shares: "100" },
          { fillId: "1:0", partId: null, shares: "10" },
        ],
      },
      "2026-12-08T16:00:00Z",
    );
    const after = report({
      batches,
      declarations: serializeResolutions(desk.book.storedDeclarations()),
      date: "2026-12-08",
    });
    assert.equal(after.unmatched.count, 0);
    assert.deepEqual(after.combined.totals.stock, { gross: "2200", fees: "0.2", net: "2199.8" });
    assert.equal(after.lotAssignments.length, 1);
    applyLotAction(
      desk.book,
      desk.book.derive(Instant.fromEpochMs(NOW_MS).toISOString()),
      { action: "undo-lot-assignment", declarationId: after.lotAssignments[0]?.declarationId ?? "" },
      "2026-12-08T17:00:00Z",
    );
    const undone = report({
      batches,
      declarations: serializeResolutions(desk.book.storedDeclarations()),
      date: "2026-12-08",
    });
    assert.equal(undone.unmatched.count, 1);
  });

  it("assigning part of a lot splits it; the rest stays open", () => {
    const batches = [...base, sale(-50)];
    const desk = load({ batches });
    applyLotAction(
      desk.book,
      desk.snapshot,
      { action: "assign-lots", saleFillId: "4:0", salePartId: null, lots: [{ fillId: "3:1", partId: null, shares: "50" }] },
      "2026-12-08T16:00:00Z",
    );
    const after = report({
      batches,
      declarations: serializeResolutions(desk.book.storedDeclarations()),
      date: "2026-12-08",
    });
    assert.equal(after.unmatched.count, 0);
    assert.deepEqual(after.combined.totals.stock, { gross: "1000", fees: "0.2", net: "999.8" });
    assert.deepEqual(after.open.rows.filter((r) => r.type === "long-stock").map((r) => r.quantity).sort(), ["10", "50"]);
  });
});

describe("P&L: mid-marking, accounts, completeness", () => {
  const batches = [
    opt(SPY_CALL, 1, "2026-11-03T17:00:00Z", -1, 2, "OPENING"),
    opt(SPY_PUT_B, 2, "2026-11-03T17:00:01Z", -1, 3, "OPENING"),
  ];

  it("marks open intents at the bid/ask mid and blanks the total when any mark is missing", () => {
    const view = report({
      batches,
      quotes: quotesOf({ "SPY   270115C00700000": { bid: 1, ask: 1.2 } }),
    });
    assert.equal(view.open.count, 2);
    assert.equal(view.open.marked, 1);
    assert.equal(view.open.total, null);
    assert.equal(view.open.rows.find((r) => r.instrument.startsWith("SPY 2027-01-15 700"))?.mark, "90");
    const quotes = quotesOf({ "SPY   270115C00700000": { bid: 1, ask: 1.2 } });
    const lookup = quotes.lookup(optionInstrument(SPY_CALL), NOW_MS);
    assert.equal(lookup.state, "ok");
    assert.equal(lookup.quote?.mid().amount.toString(), "1.1");
  });

  it("selects accounts without widening an empty or unknown choice", () => {
    const a = [
      opt(SPY_CALL, 1, "2026-12-01T17:00:00Z", -1, 2, "OPENING", [], 101, ACCOUNT),
      opt(SPY_CALL, 2, "2026-12-14T17:00:00Z", 1, 1, "CLOSING", [], 102, ACCOUNT),
    ];
    const b = [
      opt(SPY_PUT_B, 3, "2026-12-01T17:00:00Z", -1, 2, "OPENING", [], 103, ACCOUNT_B),
      opt(SPY_PUT_B, 4, "2026-12-14T17:00:00Z", 1, 1.5, "CLOSING", [], 104, ACCOUNT_B),
    ];
    const deskAccounts = [deskAccount(ACCOUNT, MASK_A), deskAccount(ACCOUNT_B, MASK_B)];
    const all = report({ batches: [...a, ...b], deskAccounts });
    assert.equal(all.combined.totals.combined.net, "150");
    const empty = report({ batches: [...a, ...b], deskAccounts, accounts: [] });
    assert.equal(empty.selection.state, "unavailable");
    assert.equal(empty.combined.totals.combined.net, "0");
    const onlyB = report({ batches: [...a, ...b], deskAccounts, accounts: [ACCOUNT_B] });
    assert.equal(onlyB.combined.totals.combined.net, "50");
    const unknown = report({ batches: [...a, ...b], deskAccounts, accounts: ["missing"] });
    assert.equal(unknown.selection.state, "unavailable");
  });

  it("reads completeness from the caller and flags a future or pre-lookback window", () => {
    const incomplete: Completeness = {
      state: "incomplete",
      unreadSpans: [{ startMs: NOW_MS - 20 * 86_400_000, endMs: NOW_MS - 10 * 86_400_000 }],
      unreadDays: 10,
      gapBeforeWindow: true,
      untrustedSpans: [],
    };
    const view = report({
      batches,
      date: "2026-12-01",
      deskAccounts: [deskAccount(ACCOUNT, MASK_A, incomplete)],
    });
    assert.equal(view.combined.completeness, "incomplete");
    assert.ok(view.accounts[0]?.completeness.gapBeforeWindow);
    const future = report({ batches: [], date: "2026-12-20" });
    assert.ok(future.notes.some((n) => n.kind === "future-window"));
    const old = report({ batches: [], kind: "month", date: "2025-01-01" });
    assert.ok(old.notes.some((n) => n.kind === "before-lookback"));
  });

  it("captures a session close once and lists close needs after the cutoff", () => {
    const desk = load({ batches: [opt(NVDA_PUT, 1, "2026-12-01T17:00:00Z", -1, 1, "OPENING")] });
    const asOf = Instant.fromEpochMs(NOW_MS);
    const needs = closeNeeds(desk.snapshot, asOf);
    assert.deepEqual(needs.map((n) => [n.symbol, n.date.toString()]), [["NVDA", "2026-12-11"]]);
    const book = SessionCloseBook.fromParts([{ symbol: "NVDA", price: 120, timeMs: Instant.parse(FRIDAY_CLOSE).epochNumber }]);
    const store = book.capture(needs, NOW_MS);
    assert.ok(store);
    const later = SessionCloseBook.fromParts([], store);
    assert.equal(later.closeOn("NVDA", CalendarDate.parse("2026-12-11")).status, "price");
    assert.equal(later.capture(needs, NOW_MS), null);
    const open = desk.snapshot.intents[0];
    assert.ok(open);
    const assessment = SettlementPolicy.assess(open, asOf, later);
    assert.equal(assessment.kind, "presumed-worthless");
  });
});
