import type { Campaign } from "../campaign.ts";
import type { CalendarDate } from "../instant.ts";
import type { Intent } from "../intent.ts";
import type { Money } from "../money.ts";
import type { Pnl } from "../pnl.ts";
import type { MarkState } from "../quote-book.ts";
import type { Assessment } from "./settlement-policy.ts";

export type RealizedBasis = "tape" | "presumed";

/**
 * A closed intent's realized P&L, dated to its close. A presumed entry is a
 * still-open option the settlement policy presumed settled, dated to its
 * expiration, with only its opening fees.
 *
 * heldBy names the campaign that books this intent's realized as one
 * campaign result (decision 1). Such an entry is never in the headline:
 * while the campaign is open it is held on the campaign line ("rolled");
 * once it closes the CampaignResult carries it.
 */
export class RealizedEntry {
  readonly kind = "realized" as const;
  readonly intent: Intent;
  readonly pnl: Pnl;
  readonly closedOn: CalendarDate;
  readonly basis: RealizedBasis;
  readonly heldBy: string | null;
  readonly campaignOpen: boolean;
  readonly assessment: Assessment | null;

  constructor(args: {
    intent: Intent;
    pnl: Pnl;
    closedOn: CalendarDate;
    basis: RealizedBasis;
    heldBy: string | null;
    campaignOpen: boolean;
    assessment?: Assessment | null;
  }) {
    this.intent = args.intent;
    this.pnl = args.pnl;
    this.closedOn = args.closedOn;
    this.basis = args.basis;
    this.heldBy = args.heldBy;
    this.campaignOpen = args.campaignOpen;
    this.assessment = args.assessment ?? null;
  }

  inHeadline(): boolean {
    return this.heldBy === null;
  }

  tags(): string[] {
    const tags: string[] = [];
    if (this.basis === "presumed") {
      tags.push("presumed");
      if (this.assessment?.kind === "presumed-cash-settled") tags.push("cash-settled");
      else tags.push("expiration");
    } else if (this.intent.closeReason === "worthless-expiration") {
      tags.push("expiration");
    } else if (this.intent.closeReason === "assignment") {
      tags.push("assignment");
    } else if (this.intent.closeReason === "manual-match") {
      tags.push("matched by hand");
    }
    if (this.heldBy !== null) tags.push(this.campaignOpen ? "rolled" : "campaign");
    return tags;
  }
}

/** A declared campaign whose last member closed: its total realized, booked on the campaign close date. */
export class CampaignResultEntry {
  readonly kind = "campaign-result" as const;
  readonly campaign: Campaign;
  readonly members: readonly RealizedEntry[];
  readonly pnl: Pnl;
  readonly closedOn: CalendarDate;

  constructor(campaign: Campaign, members: readonly RealizedEntry[], pnl: Pnl, closedOn: CalendarDate) {
    this.campaign = campaign;
    this.members = members;
    this.pnl = pnl;
    this.closedOn = closedOn;
  }

  inHeadline(): boolean {
    return true;
  }

  tags(): string[] {
    return this.members.some((m) => m.basis === "presumed") ? ["campaign", "presumed"] : ["campaign"];
  }
}

/** An open intent, marked at mid. Never realized. */
export class OpenEntry {
  readonly kind = "open" as const;
  readonly intent: Intent;
  readonly mark: Money | null;
  readonly mid: Money | null;
  readonly markState: MarkState;
  readonly quoteTimeMs: number | null;
  readonly symbol: string;

  constructor(args: {
    intent: Intent;
    mark: Money | null;
    mid: Money | null;
    markState: MarkState;
    quoteTimeMs: number | null;
    symbol: string;
  }) {
    this.intent = args.intent;
    this.mark = args.mark;
    this.mid = args.mid;
    this.markState = args.markState;
    this.quoteTimeMs = args.quoteTimeMs;
    this.symbol = args.symbol;
  }

  get accruedFees(): Money {
    return this.intent.accruedFees;
  }

  inHeadline(): boolean {
    return false;
  }

  tags(): string[] {
    const tags: string[] = [];
    if (this.intent.flaggedMissingFill) tags.push("waiting for fill");
    if (this.intent.campaignId !== null) tags.push("campaign");
    return tags;
  }
}

export type PendingWhy =
  | "pending-assignment"
  | "pending-exercise"
  | "awaiting-settlement-print"
  | "awaiting-close";

/** An open option past its cutoff that the policy would not presume. Not realized, not marked worthless. */
export class PendingEntry {
  readonly kind = "pending" as const;
  readonly intent: Intent;
  readonly why: PendingWhy;
  readonly assessment: Assessment;

  constructor(intent: Intent, why: PendingWhy, assessment: Assessment) {
    this.intent = intent;
    this.why = why;
    this.assessment = assessment;
  }

  inHeadline(): boolean {
    return false;
  }

  tags(): string[] {
    return [this.why];
  }
}

export type PnlEntry = RealizedEntry | CampaignResultEntry | OpenEntry | PendingEntry;
