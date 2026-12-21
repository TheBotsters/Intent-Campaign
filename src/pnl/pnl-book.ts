import type { Campaign } from "../campaign.ts";
import { Contract } from "../contract.ts";
import type { CalendarDate, Instant } from "../instant.ts";
import type { Intent } from "../intent.ts";
import { Money } from "../money.ts";
import { pacificDateOf, type ReportingWindow } from "../pacific-time.ts";
import { Pnl } from "../pnl.ts";
import type { BookSnapshot } from "../position-book.ts";
import type { QuoteBook } from "../quote-book.ts";
import { UnmatchedCampaignReason } from "../reasons.ts";
import type { UnmatchedLeg } from "../unmatched.ts";
import { CampaignResultEntry, OpenEntry, PendingEntry, RealizedEntry, type PnlEntry } from "./pnl-entry.ts";
import type { SessionCloseBook } from "./session-close-book.ts";
import { SettlementPolicy, type Assessment } from "./settlement-policy.ts";

/** An account filter: null means every account. */
export type AccountFilter = ReadonlySet<string> | null;

/** One headline line, bucketed, dated, and attributed to an account. */
export interface HeadlinePiece {
  readonly date: CalendarDate;
  readonly account: string;
  readonly underlying: string;
  readonly bucket: "option" | "stock";
  readonly pnl: Pnl;
}

type Resolution =
  | { readonly kind: "closed"; readonly pnl: Pnl; readonly date: CalendarDate }
  | { readonly kind: "presumed"; readonly pnl: Pnl; readonly date: CalendarDate; readonly assessment: Assessment }
  | { readonly kind: "open" }
  | { readonly kind: "pending"; readonly assessment: Assessment };

/**
 * Turns a BookSnapshot into P&L entries as of a time. The only place a
 * settlement presumption is applied.
 *
 * A closed intent is Realized, unless it is a member of a declared
 * campaign: then its realized is held on the campaign line while the
 * campaign is open, and booked as one CampaignResult dated to the campaign
 * close once every member is closed (decision 1). A campaign flagged
 * roll-undone has no roll any more, so its members count on their own close
 * dates. An open intent before its cutoff is Open; after the cutoff the
 * SettlementPolicy decides: Realized (presumed) or Pending.
 */
export class PnlBook {
  readonly snapshot: BookSnapshot;
  readonly asOf: Instant;
  private readonly quotes: QuoteBook;
  private readonly closes: SessionCloseBook;
  private readonly nowMs: number;
  private built: PnlEntry[] | null = null;

  constructor(snapshot: BookSnapshot, asOf: Instant, quotes: QuoteBook, closes: SessionCloseBook) {
    this.snapshot = snapshot;
    this.asOf = asOf;
    this.quotes = quotes;
    this.closes = closes;
    this.nowMs = asOf.epochNumber;
  }

  entries(): readonly PnlEntry[] {
    this.built ??= this.build();
    return this.built;
  }

  /** Campaign ids whose roll was undone: their members count on their own. */
  undoneCampaignIds(): ReadonlySet<string> {
    return new Set(
      this.snapshot.unmatchedCampaigns
        .filter((flag) => flag.reason === UnmatchedCampaignReason.RollUndone)
        .map((flag) => flag.campaignId),
    );
  }

  /** Declared campaigns that book as one result (not roll-undone). */
  campaigns(): readonly Campaign[] {
    const undone = this.undoneCampaignIds();
    return this.snapshot.campaigns.filter((c) => !undone.has(c.id));
  }

  /** Headline entries (Realized not held, and CampaignResults) dated inside the window (null: all time). */
  realizedIn(window: ReportingWindow | null, accounts: AccountFilter): (RealizedEntry | CampaignResultEntry)[] {
    return this.entries().filter(
      (e): e is RealizedEntry | CampaignResultEntry =>
        (e.kind === "realized" || e.kind === "campaign-result") &&
        e.inHeadline() &&
        (window === null || window.contains(e.closedOn)) &&
        inAccounts(accountOf(e), accounts),
    );
  }

  campaignResultsIn(window: ReportingWindow, accounts: AccountFilter): CampaignResultEntry[] {
    return this.realizedIn(window, accounts).filter((e): e is CampaignResultEntry => e.kind === "campaign-result");
  }

  /** Closed members of campaigns that are still open, closed inside the window: held, not in the headline. */
  heldIn(window: ReportingWindow, accounts: AccountFilter): RealizedEntry[] {
    return this.entries().filter(
      (e): e is RealizedEntry =>
        e.kind === "realized" && e.heldBy !== null && e.campaignOpen && window.contains(e.closedOn) && inAccounts(e.intent.accountKey, accounts),
    );
  }

  /** Every realized entry (headline or held) closed inside the window. */
  closedIn(window: ReportingWindow, accounts: AccountFilter): RealizedEntry[] {
    return this.entries().filter(
      (e): e is RealizedEntry =>
        e.kind === "realized" && window.contains(e.closedOn) && inAccounts(e.intent.accountKey, accounts),
    );
  }

  /**
   * The headline split into bucketed pieces. A campaign result is split into
   * its members' own P&L and buckets, all dated to the campaign close, so the
   * pieces add up to the result exactly.
   */
  headlinePieces(window: ReportingWindow | null, accounts: AccountFilter): HeadlinePiece[] {
    const pieces: HeadlinePiece[] = [];
    for (const entry of this.realizedIn(window, accounts)) {
      const members = entry.kind === "campaign-result" ? entry.members : [entry];
      for (const member of members) {
        pieces.push({
          date: entry.closedOn,
          account: member.intent.accountKey,
          underlying: member.intent.underlying(),
          bucket: member.intent.bucket(),
          pnl: member.pnl,
        });
      }
    }
    return pieces;
  }

  /** Intents (any state) whose first opening fill is inside the window. */
  openedIn(window: ReportingWindow, accounts: AccountFilter): Intent[] {
    return this.snapshot.intents.filter(
      (intent) => window.contains(intent.openedOn()) && inAccounts(intent.accountKey, accounts),
    );
  }

  open(accounts: AccountFilter): OpenEntry[] {
    return this.entries().filter((e): e is OpenEntry => e.kind === "open" && inAccounts(e.intent.accountKey, accounts));
  }

  pending(accounts: AccountFilter): PendingEntry[] {
    return this.entries().filter((e): e is PendingEntry => e.kind === "pending" && inAccounts(e.intent.accountKey, accounts));
  }

  /** Unmatched fills and parts whose own fill is dated (Pacific) inside the window. */
  unmatchedIn(window: ReportingWindow, accounts: AccountFilter): UnmatchedLeg[] {
    return this.snapshot.unmatched.filter(
      (row) => window.contains(pacificDateOf(row.fill.time.epochNumber)) && inAccounts(row.accountKey, accounts),
    );
  }

  /** Mark of one open intent, or null (missing, invalid). */
  markOf(intent: Intent): Money | null {
    const looked = this.quotes.lookup(intent.instrument, this.nowMs);
    return looked.quote ? intent.mark(looked.quote) : null;
  }

  private resolve(intent: Intent): Resolution {
    if (intent.state === "closed") {
      const pnl = intent.realizedPnl;
      const date = intent.closedOn();
      if (pnl && date) return { kind: "closed", pnl, date };
      return { kind: "open" };
    }
    const contract = intent.instrument;
    if (!(contract instanceof Contract) || intent.flaggedMissingFill) return { kind: "open" };
    const assessment = SettlementPolicy.assess(intent, this.asOf, this.closes);
    switch (assessment.kind) {
      case "not-yet":
        return { kind: "open" };
      case "presumed-worthless":
        return { kind: "presumed", pnl: intent.pnlIfSettledAt(Money.zero("USD")), date: contract.expiration, assessment };
      case "presumed-cash-settled":
        return { kind: "presumed", pnl: intent.pnlIfSettledAt(assessment.cash), date: contract.expiration, assessment };
      default:
        return { kind: "pending", assessment };
    }
  }

  private build(): PnlEntry[] {
    const out: PnlEntry[] = [];
    const campaignOf = new Map<string, Campaign>();
    for (const campaign of this.campaigns()) {
      for (const member of campaign.members) campaignOf.set(member.id, campaign);
    }
    const resolved = new Map<string, Resolution>();
    for (const intent of this.snapshot.intents) resolved.set(intent.id, this.resolve(intent));

    const campaignClosed = new Map<string, boolean>();
    for (const campaign of this.campaigns()) {
      campaignClosed.set(
        campaign.id,
        campaign.members.every((m) => {
          const r = resolved.get(m.id);
          return r?.kind === "closed" || r?.kind === "presumed";
        }),
      );
    }

    const membersOf = new Map<string, RealizedEntry[]>();
    for (const intent of this.snapshot.intents) {
      const r = resolved.get(intent.id);
      if (!r) continue;
      const campaign = campaignOf.get(intent.id) ?? null;
      if (r.kind === "closed" || r.kind === "presumed") {
        const entry = new RealizedEntry({
          intent,
          pnl: r.pnl,
          closedOn: r.date,
          basis: r.kind === "closed" ? "tape" : "presumed",
          heldBy: campaign ? campaign.id : null,
          campaignOpen: campaign ? !(campaignClosed.get(campaign.id) ?? false) : false,
          assessment: r.kind === "presumed" ? r.assessment : null,
        });
        out.push(entry);
        if (campaign) {
          const list = membersOf.get(campaign.id) ?? [];
          list.push(entry);
          membersOf.set(campaign.id, list);
        }
        continue;
      }
      if (r.kind === "pending") {
        out.push(new PendingEntry(intent, pendingWhy(r.assessment), r.assessment));
        continue;
      }
      const looked = this.quotes.lookup(intent.instrument, this.nowMs);
      out.push(
        new OpenEntry({
          intent,
          mark: looked.quote ? intent.mark(looked.quote) : null,
          mid: looked.quote ? looked.quote.mid() : null,
          markState: looked.state,
          quoteTimeMs: looked.quoteTimeMs,
          symbol: looked.symbol,
        }),
      );
    }

    for (const campaign of this.campaigns()) {
      if (!(campaignClosed.get(campaign.id) ?? false)) continue;
      const members = membersOf.get(campaign.id) ?? [];
      let date: CalendarDate | null = null;
      let pnl = Pnl.zero("USD");
      for (const m of members) {
        pnl = pnl.add(m.pnl);
        if (date === null || m.closedOn.compare(date) > 0) date = m.closedOn;
      }
      if (date !== null) out.push(new CampaignResultEntry(campaign, members, pnl, date));
    }
    return out;
  }
}

function pendingWhy(assessment: Assessment): PendingEntry["why"] {
  switch (assessment.kind) {
    case "pending-assignment":
      return assessment.reason;
    case "pending-index":
      return "awaiting-settlement-print";
    default:
      return "awaiting-close";
  }
}

export function accountOf(entry: RealizedEntry | CampaignResultEntry): string {
  if (entry.kind === "realized") return entry.intent.accountKey;
  return entry.campaign.members[0]?.accountKey ?? "";
}

function inAccounts(account: string, accounts: AccountFilter): boolean {
  return accounts === null || accounts.has(account);
}
