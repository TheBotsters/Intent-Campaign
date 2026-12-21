import type { CompletenessState, Span } from "../completeness.ts";
import { Contract } from "../contract.ts";
import { DeclarationKind } from "../declaration.ts";
import { Decimal } from "../decimal.ts";
import type { Fill } from "../fill.ts";
import { CalendarDate } from "../instant.ts";
import type { AssignedLeg } from "../leg.ts";
import { Money } from "../money.ts";
import { isoOf, pacificDateOf, type ReportingWindow } from "../pacific-time.ts";
import { Pnl } from "../pnl.ts";
import { splitProRata } from "../pro-rata.ts";
import { isStock, type Instrument } from "../stock.ts";
import { UnmatchedReason, type UnmatchedLeg } from "../unmatched.ts";
import type { LoadedDesk } from "./inputs.ts";
import { closedMatchLegKeys, isLotAssignment, lotCandidates } from "./lot-assignment.ts";
import { PnlBook, type AccountFilter, type HeadlinePiece } from "./pnl-book.ts";
import type { CampaignResultEntry, OpenEntry, PendingEntry, RealizedEntry } from "./pnl-entry.ts";
import {
  PNL_SCHEMA_VERSION,
  type AccountBlock,
  type BucketTotals,
  type CampaignMemberView,
  type CampaignView,
  type CompletenessView,
  type LegView,
  type NoteView,
  type OpenView,
  type PendingView,
  type PnlFigure,
  type PnlReport,
  type RealizedGroup,
  type SelectionView,
  type UnmatchedView,
} from "./schema.ts";

export interface ReportArgs {
  readonly nowMs: number;
  readonly desk: LoadedDesk;
  readonly book: PnlBook;
  readonly window: ReportingWindow;
  /**
   * The user's stored choice of account hashes, or null when none is stored.
   * Never widened: a choice naming an account that is not readable, or an
   * empty choice, makes the selection unavailable.
   */
  readonly accounts: readonly string[] | null;
  /** Last four digits of the default account, used only when no choice is stored. */
  readonly defaultLast4?: string | null;
  readonly sync: SyncView | null;
  /** How far back the stored tape is expected to cover. */
  readonly lookbackMs: number;
}

/** Last sync outcome for one account, as the report reads it. */
export interface SyncAccountView {
  readonly hash: string;
  readonly status: string;
  readonly problems: readonly { readonly reason: string }[];
}

export interface SyncView {
  readonly accounts: readonly SyncAccountView[];
}

/**
 * Shapes one window and account set as data (schema version 1). No behavior
 * beyond selecting, grouping, adding and formatting: every number comes from
 * an Intent, a Campaign or the PnlBook.
 */
export function buildPnlReport(args: ReportArgs): PnlReport {
  const { desk, book, window, nowMs } = args;
  const today = pacificDateOf(nowMs);
  const { selected, selection } = selectAccounts(desk, args.accounts, args.defaultLast4 ?? null);
  const label = (hash: string): string => desk.masks.get(hash) ?? "account ••••";
  const unverified = desk.unverifiedActivityIds;

  // Totals.
  const pieces = book.headlinePieces(window, selected);
  const held = book.heldIn(window, selected);
  const campaignResults = book.campaignResultsIn(window, selected);
  const accounts: AccountBlock[] = desk.accounts.map((account) => {
    const one = new Set([account.accountHash]);
    return {
      id: account.accountHash,
      label: account.mask,
      selected: selected === null || selected.has(account.accountHash),
      totals: bucketTotals(book.headlinePieces(window, one)),
      heldInCampaigns: figure(sumPnl(book.heldIn(window, one).map((e) => e.pnl))),
      completeness: completenessOf(account, window, nowMs, args.lookbackMs, args.sync),
    };
  });
  const chosen = accounts.filter((a) => a.selected);
  const worst = worstState([
    ...chosen.map((a) => a.completeness.state),
    ...(desk.accounts.length === 0 || desk.unreadableLedgers > 0 || selection.state === "unavailable" ? (["incomplete"] as const) : []),
  ]);

  // Premium opened.
  let credit = Money.zero("USD");
  let debit = Money.zero("USD");
  let opened = 0;
  for (const intent of book.openedIn(window, selected)) {
    const premium = intent.premiumOpened();
    if (premium === null) continue;
    opened += 1;
    if (premium.isNegative()) debit = debit.add(premium.neg());
    else credit = credit.add(premium);
  }

  // Realized rows.
  const realized: RealizedGroup[] = [];
  const legView = (entry: RealizedEntry): LegView => legOf(entry, unverified);
  const standalone = book.realizedIn(window, selected).filter((e): e is RealizedEntry => e.kind === "realized");
  realized.push(...groupByOrder(standalone, label, legView, true));
  realized.push(...groupByOrder(held, label, legView, false));
  for (const result of campaignResults) realized.push(campaignGroup(result, label, legView));
  realized.sort((a, b) => (a.closedOn < b.closedOn ? 1 : a.closedOn > b.closedOn ? -1 : a.id.localeCompare(b.id)));

  // Campaigns.
  const campaigns = campaignViews(book, window, selected, label);

  // Open and pending.
  const openEntries = book.open(selected);
  const openRows = openEntries.map((e) => openView(e, today, label)).sort(
    (a, b) => (a.dte ?? 1e9) - (b.dte ?? 1e9) || a.instrument.localeCompare(b.instrument),
  );
  let openTotal: Money | null = Money.zero("USD");
  let marked = 0;
  for (const e of openEntries) {
    if (e.mark === null) openTotal = null;
    else {
      marked += 1;
      if (openTotal !== null) openTotal = openTotal.add(e.mark);
    }
  }
  const pending = book.pending(selected).map((e) => pendingView(e, label));

  // Unmatched.
  const claimed = closedMatchLegKeys(desk.resolutions.declarations);
  const unmatchedRows = book.unmatchedIn(window, selected).map((row) => unmatchedView(row, desk, label, claimed));
  const unmatchedFees = unmatchedRows.reduce((sum, r) => sum.add(Decimal.parse(r.fees)), Decimal.zero());

  // Lot assignments (for undo).
  const fillById = new Map(desk.fills.map((f) => [f.id, f]));
  const lotAssignments = desk.resolutions.declarations
    .filter((d) => isLotAssignment(d, fillById))
    .flatMap((d) => {
      const saleLegs = d.legs.filter((leg) => fillById.get(leg.fillId)?.side === "sell");
      const sale = fillById.get(saleLegs[0]?.fillId ?? "");
      if (!sale) return [];
      if (selected !== null && !selected.has(sale.accountKey)) return [];
      const shares = saleLegs.reduce((sum, leg) => sum.add(legQuantity(desk, leg.fillId, leg.partId)), Decimal.zero());
      return [{
        declarationId: d.id,
        account: label(sale.accountKey),
        instrument: instrumentLabel(sale.instrument),
        saleDate: pacificDateOf(sale.time.epochNumber).toString(),
        shares: shares.toString(),
        lots: d.legs.length - saleLegs.length,
      }];
    });

  // Fee check over the fills this window shows.
  let feesUnverified = 0;
  const countedFills = new Set<string>();
  const countFill = (fill: Fill): void => {
    if (countedFills.has(fill.id)) return;
    countedFills.add(fill.id);
    if (unverified.has(fill.activityId)) feesUnverified += 1;
  };
  for (const e of [...standalone, ...held, ...campaignResults.flatMap((c) => c.members)]) {
    for (const leg of [...e.intent.openingLegs, ...e.intent.closingLegs]) countFill(leg.fill);
  }
  for (const row of book.unmatchedIn(window, selected)) countFill(row.fill);

  const excludedByReason = new Map<string, number>();
  for (const row of desk.excluded) {
    const reason = row.reason.split(":")[0] ?? row.reason;
    excludedByReason.set(reason, (excludedByReason.get(reason) ?? 0) + 1);
  }

  const notes: NoteView[] = [{ kind: "missing-fill-check-off", text: "The missing-fill check is off until orders are read." }];
  if (desk.unreadableLedgers > 0) {
    notes.push({ kind: "unreadable-ledgers", text: `${desk.unreadableLedgers.toString()} stored ledger file(s) could not be read; totals are incomplete.` });
  }
  if (desk.resolutions.dropped > 0) {
    notes.push({ kind: "declarations-dropped", text: `${desk.resolutions.dropped.toString()} stored declaration(s) could not be read. Matching from this window is off until that is fixed.` });
  }
  if (desk.snapshot.unresolvedDeclarations.length > 0) {
    notes.push({ kind: "declarations-unresolved", text: `${desk.snapshot.unresolvedDeclarations.length.toString()} declaration(s) could not be applied.` });
  }
  for (const flag of desk.snapshot.unmatchedCampaigns) {
    if (flag.reason === "roll-undone") {
      notes.push({ kind: "campaign-roll-undone", text: `A campaign of ${flag.intentIds.length.toString()} intent(s) needs attention: its roll was undone, so its members count on their own close dates.` });
    }
  }
  if (window.spanMs().startMs < nowMs - args.lookbackMs) {
    notes.push({ kind: "before-lookback", text: "This window starts before the 364-day lookback; earlier days are not read." });
  }
  if (window.spanMs().startMs > nowMs) {
    notes.push({ kind: "future-window", text: "This window has not started yet; nothing in it is final." });
  }
  if (selection.message !== null) notes.unshift({ kind: `selection-${selection.state}`, text: selection.message });
  if (feesUnverified > 0) {
    notes.push({ kind: "fees-unverified", text: `Fees unverified: ${feesUnverified.toString()} fill(s). The broker's net amount does not match the item costs (or is missing). Numbers are unchanged.` });
  }

  return {
    schemaVersion: PNL_SCHEMA_VERSION,
    asOf: isoOf(nowMs),
    currency: "USD",
    window: {
      kind: window.kind,
      label: window.label(),
      first: window.first.toString(),
      last: window.last.toString(),
      previous: window.previous().first.toString(),
      next: window.next().first.toString(),
      isCurrent: window.contains(today),
    },
    accounts,
    selection,
    combined: {
      totals: bucketTotals(pieces),
      heldInCampaigns: figure(sumPnl(held.map((e) => e.pnl))),
      campaignResults: figure(sumPnl(campaignResults.map((e) => e.pnl))),
      completeness: worst,
    },
    premiumOpened: {
      credit: credit.amount.toString(),
      debit: debit.amount.toString(),
      net: credit.sub(debit).amount.toString(),
      count: opened,
    },
    byUnderlying: byUnderlying(pieces),
    byDay: window.kind === "month" ? window.days().map((date) => ({ date: date.toString(), totals: bucketTotals(pieces.filter((p) => p.date.compare(date) === 0)) })) : [],
    realized,
    campaigns,
    open: { rows: openRows, total: openTotal === null ? null : openTotal.amount.toString(), marked, count: openEntries.length },
    pending,
    unmatched: { rows: unmatchedRows, count: unmatchedRows.length, fees: unmatchedFees.toString() },
    lotAssignments,
    feesUnverified,
    excluded: [...excludedByReason].map(([reason, count]) => ({ reason, count })),
    notes,
  };
}

/**
 * Which accounts a report covers. A stored choice is used as given when
 * every account it names is readable; otherwise (or when it is empty) the
 * selection is unavailable and nothing is totalled: never widened to all.
 * With no stored choice: the one account whose masked number ends in the
 * default last four, else every account.
 */
export function selectAccounts(
  desk: LoadedDesk,
  accounts: readonly string[] | null,
  defaultLast4: string | null,
): { selected: AccountFilter; selection: SelectionView } {
  const known = new Set(desk.accounts.map((l) => l.accountHash));
  if (accounts !== null) {
    const missing = accounts.filter((id) => !known.has(id)).length;
    if (accounts.length === 0) {
      return { selected: new Set(), selection: { state: "unavailable", message: "No account is selected. Tick an account to see its P&L." } };
    }
    if (missing > 0) {
      return {
        selected: new Set(),
        selection: {
          state: "unavailable",
          message: `${missing.toString()} chosen account(s) are not in the stored data (unreadable, moved aside, or not read yet), so no totals are shown. Tick the accounts to show.`,
        },
      };
    }
    return { selected: new Set(accounts), selection: { state: "chosen", message: null } };
  }
  if (defaultLast4 !== null) {
    const matches = desk.accounts.filter((l) => l.mask.replace(/\D/g, "").endsWith(defaultLast4));
    const [only, ...more] = matches;
    if (only && more.length === 0) return { selected: new Set([only.accountHash]), selection: { state: "default", message: null } };
  }
  return { selected: null, selection: { state: "all", message: null } };
}

function figure(pnl: Pnl): PnlFigure {
  return { gross: pnl.gross.amount.toString(), fees: pnl.fees.amount.toString(), net: pnl.net.amount.toString() };
}

function sumPnl(list: readonly Pnl[]): Pnl {
  return list.reduce((sum, p) => sum.add(p), Pnl.zero("USD"));
}

function bucketTotals(pieces: readonly HeadlinePiece[]): BucketTotals {
  const options = sumPnl(pieces.filter((p) => p.bucket === "option").map((p) => p.pnl));
  const stock = sumPnl(pieces.filter((p) => p.bucket === "stock").map((p) => p.pnl));
  return { options: figure(options), stock: figure(stock), combined: figure(options.add(stock)) };
}

function byUnderlying(pieces: readonly HeadlinePiece[]): PnlReport["byUnderlying"] {
  const map = new Map<string, { options: Money; stock: Money }>();
  for (const p of pieces) {
    const row = map.get(p.underlying) ?? { options: Money.zero("USD"), stock: Money.zero("USD") };
    if (p.bucket === "option") row.options = row.options.add(p.pnl.net);
    else row.stock = row.stock.add(p.pnl.net);
    map.set(p.underlying, row);
  }
  return [...map]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([underlying, row]) => ({
      underlying,
      options: row.options.amount.toString(),
      stock: row.stock.amount.toString(),
      total: row.options.add(row.stock).amount.toString(),
    }));
}

function worstState(states: readonly CompletenessState[]): CompletenessState {
  if (states.includes("incomplete")) return "incomplete";
  if (states.includes("provisional")) return "provisional";
  return "complete";
}

function spanViews(spans: readonly Span[]): { start: string; end: string }[] {
  return spans.map((s) => ({ start: isoOf(s.startMs), end: isoOf(s.endMs) }));
}

function completenessOf(
  account: LoadedDesk["accounts"][number],
  window: ReportingWindow,
  nowMs: number,
  lookbackMs: number,
  sync: SyncView | null,
): CompletenessView {
  const summary = sync?.accounts.find((a) => a.hash === account.accountHash) ?? null;
  const syncStatus = summary ? summary.status : account.lastSyncMs === null ? "never-synced" : "stored";
  const c = account.completeness(window, nowMs - lookbackMs, nowMs);
  const failed = syncStatus !== "fresh" && syncStatus !== "stored";
  return {
    state: failed ? "incomplete" : c.state,
    unreadSpans: spanViews(c.unreadSpans),
    unreadDays: c.unreadDays,
    gapBeforeWindow: c.gapBeforeWindow,
    untrustedSpans: spanViews(c.untrustedSpans),
    syncStatus,
    problems: summary ? summary.problems.map((p) => p.reason) : [],
  };
}

export function instrumentLabel(instrument: Instrument): string {
  if (isStock(instrument)) return instrument.symbol;
  return `${instrument.root} ${instrument.expiration.toString()} ${instrument.strike.toString()} ${instrument.right === "call" ? "C" : "P"}`;
}

/** cash ÷ (quantity × multiplier), to 4 places, or null. */
function perUnit(cash: Money, quantity: Decimal, multiplier: bigint): string | null {
  const units = quantity.mul(Decimal.fromBigInt(multiplier));
  if (!units.isPositive()) return null;
  const scaled = (cash.amount.minor * 10n ** 8n) / units.minor;
  const value = Decimal.fromMinor(scaled);
  // Round to 4 places for display.
  const step = 10_000n;
  const rounded = ((value.minor + (value.minor >= 0n ? step / 2n : -step / 2n)) / step) * step;
  return Decimal.fromMinor(rounded).toString();
}

function totalCash(legs: readonly AssignedLeg[]): Money {
  return legs.reduce((sum, leg) => sum.add(leg.notional()), Money.zero("USD"));
}

function totalQty(legs: readonly AssignedLeg[]): Decimal {
  return legs.reduce((sum, leg) => sum.add(leg.quantity), Decimal.zero());
}

function legOf(entry: RealizedEntry, unverified: ReadonlySet<string>): LegView {
  const intent = entry.intent;
  const multiplier = intent.instrument instanceof Contract ? intent.instrument.multiplier : 1n;
  const openCash = totalCash(intent.openingLegs);
  const closeLegs = intent.closingLegs;
  const closeCash = entry.basis === "presumed" ? null : totalCash(closeLegs);
  const lastClose = closeLegs.reduce<AssignedLeg | null>((best, leg) => (best === null || leg.fill.time.compare(best.fill.time) > 0 ? leg : best), null);
  const fills = [...intent.openingLegs, ...closeLegs].map((l) => l.fill);
  return {
    intentId: intent.id,
    type: intent.type,
    instrument: instrumentLabel(intent.instrument),
    quantity: intent.openQuantity.toString(),
    openTime: intent.openedAt.toISOString(),
    closeTime: lastClose ? lastClose.fill.time.toISOString() : null,
    openPrice: perUnit(openCash, totalQty(intent.openingLegs), multiplier),
    closePrice: closeCash === null ? (entry.assessment?.kind === "presumed-cash-settled" ? entry.assessment.cash.amount.toString() : "0") : perUnit(closeCash, totalQty(closeLegs), multiplier),
    openCash: openCash.amount.toString(),
    closeCash: closeCash === null ? null : closeCash.amount.toString(),
    gross: entry.pnl.gross.amount.toString(),
    fees: entry.pnl.fees.amount.toString(),
    net: entry.pnl.net.amount.toString(),
    closedOn: entry.closedOn.toString(),
    basis: entry.basis,
    tags: entry.tags(),
    feesUnverified: fills.some((f) => unverified.has(f.activityId)),
  };
}

function groupByOrder(
  entries: readonly RealizedEntry[],
  label: (hash: string) => string,
  legView: (e: RealizedEntry) => LegView,
  inHeadline: boolean,
): RealizedGroup[] {
  const groups = new Map<string, RealizedEntry[]>();
  for (const e of entries) {
    const last = e.intent.closingLegs.reduce<AssignedLeg | null>((best, leg) => (best === null || leg.fill.time.compare(best.fill.time) > 0 ? leg : best), null);
    const orderId = e.basis === "tape" ? (last?.fill.orderId ?? null) : null;
    const key = orderId === null ? `intent:${e.intent.id}` : `order:${e.intent.accountKey}:${orderId}:${e.heldBy ?? ""}`;
    const list = groups.get(key) ?? [];
    list.push(e);
    groups.set(key, list);
  }
  const out: RealizedGroup[] = [];
  for (const [key, list] of groups) {
    const first = list[0];
    if (!first) continue;
    const orderId = key.startsWith("order:") ? (first.intent.closingLegs[0]?.fill.orderId ?? null) : null;
    const underlyings = [...new Set(list.map((e) => e.intent.underlying()))];
    const latest = list.reduce<CalendarDate>((d, e) => (e.closedOn.compare(d) > 0 ? e.closedOn : d), first.closedOn);
    out.push({
      id: key,
      account: label(first.intent.accountKey),
      underlying: underlyings.join("/"),
      closedOn: latest.toString(),
      orderId,
      legs: list.map(legView),
      total: figure(sumPnl(list.map((e) => e.pnl))),
      inHeadline,
      campaignId: first.heldBy,
      tags: [...new Set(list.flatMap((e) => e.tags()))],
    });
  }
  return out;
}

function campaignGroup(result: CampaignResultEntry, label: (hash: string) => string, legView: (e: RealizedEntry) => LegView): RealizedGroup {
  const first = result.campaign.members[0];
  return {
    id: `campaign:${result.campaign.id}`,
    account: label(first?.accountKey ?? ""),
    underlying: [...new Set(result.campaign.members.map((m) => m.underlying()))].join("/"),
    closedOn: result.closedOn.toString(),
    orderId: null,
    legs: result.members.map(legView),
    total: figure(result.pnl),
    inHeadline: true,
    campaignId: result.campaign.id,
    tags: ["campaign result", ...result.tags().filter((t) => t !== "campaign")],
  };
}

function campaignViews(book: PnlBook, window: ReportingWindow, selected: AccountFilter, label: (hash: string) => string): PnlReport["campaigns"] {
  const entries = book.entries();
  const byIntent = new Map<string, RealizedEntry | OpenEntry | PendingEntry>();
  for (const e of entries) if (e.kind !== "campaign-result") byIntent.set(e.intent.id, e);
  const results = new Map<string, CampaignResultEntry>();
  for (const e of entries) if (e.kind === "campaign-result") results.set(e.campaign.id, e);
  const attention = new Map(book.snapshot.unmatchedCampaigns.map((f) => [f.campaignId, f.reason]));
  const open: CampaignView[] = [];
  const closed: CampaignView[] = [];
  // Every derived campaign, including flagged ones (roll undone): those list their flag and count
  // their members on their own close dates.
  for (const campaign of book.snapshot.campaigns) {
    const account = campaign.members[0]?.accountKey ?? "";
    if (selected !== null && !selected.has(account)) continue;
    let realized = Pnl.zero("USD");
    const marks: (Money | null)[] = [];
    const members: CampaignMemberView[] = [];
    for (const m of campaign.members) {
      const e = byIntent.get(m.id);
      if (e?.kind === "realized") {
        realized = realized.add(e.pnl);
        members.push({ intentId: m.id, instrument: instrumentLabel(m.instrument), state: e.basis === "presumed" ? "presumed" : "closed", closedOn: e.closedOn.toString(), realized: figure(e.pnl), mark: null });
        continue;
      }
      const memberMark = e?.kind === "open" ? e.mark : book.markOf(m);
      marks.push(memberMark);
      members.push({ intentId: m.id, instrument: instrumentLabel(m.instrument), state: e?.kind === "pending" ? "pending" : "open", closedOn: null, realized: null, mark: memberMark === null ? null : memberMark.amount.toString() });
    }
    const result = results.get(campaign.id);
    const finalMark: Money | null = marks.some((x) => x === null)
      ? null
      : marks.reduce<Money>((sum, x) => (x === null ? sum : sum.add(x)), Money.zero("USD"));
    const view: CampaignView = {
      id: campaign.id,
      account: label(account),
      underlying: [...new Set(campaign.members.map((m) => m.underlying()))].join("/"),
      state: result ? "closed" : "open",
      closedOn: result ? result.closedOn.toString() : null,
      realized: figure(realized),
      openMark: result ? "0" : finalMark === null ? null : finalMark.amount.toString(),
      total: result ? realized.net.amount.toString() : finalMark === null ? null : realized.net.add(finalMark).amount.toString(),
      members,
      needsAttention: attention.get(campaign.id) ?? null,
    };
    if (result) {
      if (window.contains(result.closedOn)) closed.push(view);
      continue;
    }
    const flagged = view.needsAttention !== null;
    const allClosed = members.every((m) => m.state === "closed" || m.state === "presumed");
    if (flagged && allClosed) {
      // No campaign result: list it where its members closed, with its flag.
      if (members.some((m) => m.closedOn !== null && window.contains(CalendarDate.parse(m.closedOn)))) closed.push({ ...view, state: "closed", openMark: "0", total: realized.net.amount.toString() });
      continue;
    }
    open.push(view);
  }
  return { open, closed };
}

function openView(e: OpenEntry, today: CalendarDate, label: (hash: string) => string): OpenView {
  const intent = e.intent;
  const contract = intent.instrument instanceof Contract ? intent.instrument : null;
  return {
    intentId: intent.id,
    type: intent.type,
    account: label(intent.accountKey),
    underlying: intent.underlying(),
    instrument: instrumentLabel(intent.instrument),
    quantity: intent.remainingQuantity.toString(),
    openedOn: intent.openedOn().toString(),
    dte: contract ? today.daysUntil(contract.expiration) : null,
    mid: e.mid ? e.mid.amount.toString() : null,
    mark: e.mark ? e.mark.amount.toString() : null,
    markState: e.markState,
    accruedFees: e.accruedFees.amount.toString(),
    campaignId: intent.campaignId,
    tags: e.tags(),
  };
}

function pendingView(e: PendingEntry, label: (hash: string) => string): PendingView {
  const intent = e.intent;
  const contract = intent.instrument as Contract;
  const a = e.assessment;
  let detail: string;
  switch (a.kind) {
    case "pending-assignment":
      detail = `${a.reason === "pending-exercise" ? "pending exercise" : "pending assignment or exercise"}: ${a.symbol} closed at ${a.close.toString()} against strike ${contract.strike.toString()}`;
      break;
    case "awaiting-close":
      detail = `awaiting the ${a.symbol.replace(/^\$/, "")} close (${a.status})`;
      break;
    default:
      detail = "awaiting settlement print";
  }
  return {
    intentId: intent.id,
    type: intent.type,
    account: label(intent.accountKey),
    instrument: instrumentLabel(intent.instrument),
    quantity: intent.remainingQuantity.toString(),
    expiration: contract.expiration.toString(),
    why: e.why,
    detail,
    campaignId: intent.campaignId,
  };
}

function legQuantity(desk: LoadedDesk, fillId: string, partId: string | null): Decimal {
  const fill = desk.fills.find((f) => f.id === fillId);
  if (!fill) return Decimal.zero();
  if (partId === null) return fill.quantity;
  for (const d of desk.resolutions.declarations) {
    if (d.kind === DeclarationKind.Subdivision && d.fillId === fillId) {
      return d.parts.find((p) => p.id === partId)?.quantity ?? Decimal.zero();
    }
  }
  return Decimal.zero();
}

function partFees(desk: LoadedDesk, row: UnmatchedLeg): Money {
  if (row.partId === null) return row.fill.fees;
  for (const d of desk.resolutions.declarations) {
    if (d.kind === DeclarationKind.Subdivision && d.fillId === row.fillId) {
      const shares = splitProRata(row.fill.fees, d.parts.map((p) => p.quantity));
      const index = d.parts.findIndex((p) => p.id === row.partId);
      return shares[index] ?? Money.zero("USD");
    }
  }
  return Money.zero("USD");
}

function unmatchedView(row: UnmatchedLeg, desk: LoadedDesk, label: (hash: string) => string, claimed: ReadonlySet<string>): UnmatchedView {
  const multiLot = row.reason === UnmatchedReason.MultiLotStockSale;
  const candidates = multiLot && desk.resolutions.dropped === 0 ? lotCandidates(desk.snapshot, row) : [];
  return {
    id: row.id,
    fillId: row.fillId,
    partId: row.partId,
    date: pacificDateOf(row.fill.time.epochNumber).toString(),
    time: row.fill.time.toISOString(),
    reason: row.reason,
    account: label(row.accountKey),
    instrument: instrumentLabel(row.instrument),
    side: row.fill.side,
    quantity: row.quantity.toString(),
    price: row.fill.price.amount.toString(),
    fees: partFees(desk, row).amount.toString(),
    orderId: row.fill.orderId,
    actions: multiLot && desk.resolutions.dropped === 0 ? ["assign-lots"] : ["host-matcher"],
    lotCandidates: candidates.map((c) => ({
      fillId: c.fill.id,
      partId: c.partId,
      shares: c.shares.toString(),
      price: c.price.amount.toString(),
      openedAt: c.fill.time.toISOString(),
      openedOn: pacificDateOf(c.fill.time.epochNumber).toString(),
      claimed: claimed.has(c.partId === null ? c.fill.id : `${c.fill.id}#${c.partId}`) || (c.partId === null && claimed.has(c.fill.id)),
    })),
  };
}

