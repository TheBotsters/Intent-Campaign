/**
 * The P&L report schema, version 1. The one contract between the core and
 * the Day and Month windows: the windows read nothing else. Amounts are
 * decimal strings in USD. Accounts are shown as the masked last four; the
 * account id is the broker account hash (never the account number).
 */
export const PNL_SCHEMA_VERSION = 1;

export interface PnlFigure {
  readonly gross: string;
  readonly fees: string;
  readonly net: string;
}

export interface BucketTotals {
  readonly options: PnlFigure;
  readonly stock: PnlFigure;
  readonly combined: PnlFigure;
}

export interface SpanView {
  readonly start: string;
  readonly end: string;
}

export interface CompletenessView {
  readonly state: "complete" | "provisional" | "incomplete";
  readonly unreadSpans: readonly SpanView[];
  readonly unreadDays: number;
  readonly gapBeforeWindow: boolean;
  readonly untrustedSpans: readonly SpanView[];
  /** fresh, partial, failed, signed-out, offline, stored, never-synced. */
  readonly syncStatus: string;
  readonly problems: readonly string[];
}

export interface AccountBlock {
  readonly id: string;
  readonly label: string;
  readonly selected: boolean;
  readonly totals: BucketTotals;
  /** Realized of closed campaign members still held on an open campaign line, closed in this window. */
  readonly heldInCampaigns: PnlFigure;
  readonly completeness: CompletenessView;
}

export interface LegView {
  readonly intentId: string;
  readonly type: string;
  readonly instrument: string;
  readonly quantity: string;
  readonly openTime: string;
  readonly closeTime: string | null;
  readonly openPrice: string | null;
  readonly closePrice: string | null;
  readonly openCash: string;
  readonly closeCash: string | null;
  readonly gross: string;
  readonly fees: string;
  readonly net: string;
  readonly closedOn: string;
  readonly basis: "tape" | "presumed";
  readonly tags: readonly string[];
  readonly feesUnverified: boolean;
}

export interface RealizedGroup {
  readonly id: string;
  readonly account: string;
  readonly underlying: string;
  readonly closedOn: string;
  /** The broker order the closing fills share, or null (presumed, or no order id). */
  readonly orderId: string | null;
  readonly legs: readonly LegView[];
  readonly total: PnlFigure;
  readonly inHeadline: boolean;
  readonly campaignId: string | null;
  readonly tags: readonly string[];
}

export interface CampaignMemberView {
  readonly intentId: string;
  readonly instrument: string;
  readonly state: "closed" | "presumed" | "open" | "pending";
  readonly closedOn: string | null;
  readonly realized: PnlFigure | null;
  readonly mark: string | null;
}

export interface CampaignView {
  readonly id: string;
  readonly account: string;
  readonly underlying: string;
  readonly state: "open" | "closed";
  readonly closedOn: string | null;
  readonly realized: PnlFigure;
  readonly openMark: string | null;
  readonly total: string | null;
  readonly members: readonly CampaignMemberView[];
  readonly needsAttention: string | null;
}

export interface OpenView {
  readonly intentId: string;
  readonly type: string;
  readonly account: string;
  readonly underlying: string;
  readonly instrument: string;
  readonly quantity: string;
  readonly openedOn: string;
  readonly dte: number | null;
  readonly mid: string | null;
  readonly mark: string | null;
  readonly markState: string;
  readonly accruedFees: string;
  readonly campaignId: string | null;
  readonly tags: readonly string[];
}

export interface PendingView {
  readonly intentId: string;
  readonly type: string;
  readonly account: string;
  readonly instrument: string;
  readonly quantity: string;
  readonly expiration: string;
  readonly why: string;
  readonly detail: string;
  readonly campaignId: string | null;
}

export interface LotCandidateView {
  readonly fillId: string;
  readonly partId: string | null;
  readonly shares: string;
  readonly price: string;
  readonly openedAt: string;
  readonly openedOn: string;
  /** The lot is already named by a stored declaration; assigning it is rejected until that is undone. */
  readonly claimed: boolean;
}

export interface UnmatchedView {
  readonly id: string;
  readonly fillId: string;
  readonly partId: string | null;
  readonly date: string;
  readonly time: string;
  readonly reason: string;
  readonly account: string;
  readonly instrument: string;
  readonly side: string;
  readonly quantity: string;
  readonly price: string;
  readonly fees: string;
  readonly orderId: string | null;
  /** "assign-lots" for a multi-lot stock sale; "host-matcher" for everything else. */
  readonly actions: readonly string[];
  /** Open lots for that account and stock at the sale, newest first (LIFO). */
  readonly lotCandidates: readonly LotCandidateView[];
}

export interface LotAssignmentView {
  readonly declarationId: string;
  readonly account: string;
  readonly instrument: string;
  readonly saleDate: string;
  readonly shares: string;
  readonly lots: number;
}

export interface DayRow {
  readonly date: string;
  readonly totals: BucketTotals;
}

export interface UnderlyingRow {
  readonly underlying: string;
  readonly options: string;
  readonly stock: string;
  readonly total: string;
}

export interface NoteView {
  readonly kind: string;
  readonly text: string;
}

export interface PnlReport {
  readonly schemaVersion: 1;
  readonly asOf: string;
  readonly currency: "USD";
  readonly window: {
    readonly kind: "day" | "month";
    readonly label: string;
    readonly first: string;
    readonly last: string;
    readonly previous: string;
    readonly next: string;
    readonly isCurrent: boolean;
  };
  readonly accounts: readonly AccountBlock[];
  readonly selection: SelectionView;
  readonly combined: {
    readonly totals: BucketTotals;
    readonly heldInCampaigns: PnlFigure;
    readonly campaignResults: PnlFigure;
    readonly completeness: "complete" | "provisional" | "incomplete";
  };
  readonly premiumOpened: { readonly credit: string; readonly debit: string; readonly net: string; readonly count: number };
  readonly byUnderlying: readonly UnderlyingRow[];
  readonly byDay: readonly DayRow[];
  readonly realized: readonly RealizedGroup[];
  readonly campaigns: { readonly open: readonly CampaignView[]; readonly closed: readonly CampaignView[] };
  readonly open: { readonly rows: readonly OpenView[]; readonly total: string | null; readonly marked: number; readonly count: number };
  readonly pending: readonly PendingView[];
  readonly unmatched: { readonly rows: readonly UnmatchedView[]; readonly count: number; readonly fees: string };
  readonly lotAssignments: readonly LotAssignmentView[];
  readonly feesUnverified: number;
  readonly excluded: readonly { readonly reason: string; readonly count: number }[];
  readonly notes: readonly NoteView[];
}

export interface ActionResult {
  readonly ok: boolean;
  readonly message: string;
  /** The new resolutions document to save, when ok. */
  readonly declarations: string | null;
  /** Digest of the declarations document the action was computed from (ContentDigest); the host refuses to save if the file changed since. */
  readonly basisDigest: string;
}

/**
 * Which accounts the report covers. chosen: the user's stored choice;
 * default: the default account (by last four); all: no choice stored and no
 * default found. unavailable: the choice names no readable account (or is
 * empty); every figure is zero and must not be shown as a total.
 */
export interface SelectionView {
  readonly state: "chosen" | "default" | "all" | "unavailable";
  readonly message: string | null;
}
