import { Intent } from "./intent.ts";
import { Money } from "./money.ts";
import { Pnl } from "./pnl.ts";
import { Quote } from "./quote.ts";
import { CampaignReason, type UnmatchedCampaignReason } from "./reasons.ts";

/**
 * A campaign the user should look at. Derived, never stored.
 * `roll-undone`: manual matches still target a roll that was undone.
 * `roll-names-missing-intent`: the roll names an intent that is not in the book.
 */
export interface UnmatchedCampaign {
  readonly campaignId: string;
  readonly rollId: string | null;
  readonly intentIds: readonly string[];
  readonly missingIntentIds: readonly string[];
  readonly reason: UnmatchedCampaignReason;
}

export interface Unrealized {
  /** Null when any open member has no quote. Zero when every member is closed. */
  readonly total: Money | null;
  readonly byIntentId: ReadonlyMap<string, Money | null>;
}

/**
 * A container of Intents. Created only from a declaration, never inferred.
 * Realized P&L is the sum of closed members, net of fees, with gross and
 * fees kept beside the net. Open members are marked at mid from a caller quote.
 */
export class Campaign {
  readonly id: string;
  readonly reason: CampaignReason;
  readonly members: readonly Intent[];

  constructor(id: string, reason: CampaignReason, members: readonly Intent[]) {
    this.id = id;
    this.reason = reason;
    this.members = members;
  }

  realizedPnl(): Pnl {
    const currency = this.members[0]?.accruedFees.currency ?? "USD";
    return this.members.reduce((sum, intent) => {
      const realized = intent.realizedPnl;
      return realized ? sum.add(realized) : sum;
    }, Pnl.zero(currency));
  }

  unrealized(quoteFor: (intent: Intent) => Quote | null): Unrealized {
    const byIntentId = new Map<string, Money | null>();
    let total: Money | null = Money.zero(this.currency());
    for (const intent of this.members) {
      if (intent.state !== "open") continue;
      const mark = intent.mark(quoteFor(intent));
      byIntentId.set(intent.id, mark);
      // Spec section 9: a missing quote blanks the campaign total. That
      // member's own mark stays blank; other open members still have theirs.
      if (mark === null) {
        total = null;
      } else if (total !== null) {
        total = total.add(mark);
      }
    }
    return { total, byIntentId };
  }

  private currency(): string {
    return this.members[0]?.accruedFees.currency ?? "USD";
  }
}
