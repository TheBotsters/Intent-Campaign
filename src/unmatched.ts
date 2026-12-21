import { Decimal } from "./decimal.ts";
import type { Fill } from "./fill.ts";
import type { Instrument } from "./stock.ts";

/**
 * Why a fill or subdivision part sits on the unmatched list.
 * The matcher never guesses; anything outside the four auto-match rules
 * lands here with one of these reasons.
 */
export const UnmatchedReason = {
  PartialClose: "partial-close",
  SumOfSeveral: "sum-of-several",
  ScaleIn: "scale-in",
  OverClose: "over-close",
  CloseWithNoOpen: "close-with-no-open",
  /** More than one intent of this type was open at the fill's time. The matcher does not pick. */
  AmbiguousClose: "ambiguous-close",
  /** The only intent or stock lot open at the fill's time is already closed by a declaration. */
  TargetAlreadyMatched: "target-already-matched",
  /** The one open intent adds an opening leg after this fill, so the close cannot complete it. */
  TargetNotYetComplete: "target-not-yet-complete",
  Reversal: "reversal",
  ShortStock: "short-stock",
  UnknownEffect: "unknown-effect",
  AssignmentConditionsFailed: "assignment-conditions-failed",
  ExpirationUnclear: "expiration-unclear",
  LongOptionExercised: "long-option-exercised",
  LongOptionExpired: "long-option-expired",
  MultiLotStockSale: "multi-lot-stock-sale",
  CallAssignmentSharesAcrossLots: "call-assignment-shares-across-lots",
  MissingOpen: "missing-open",
  UnmatchedSubdivisionPart: "unmatched-subdivision-part",
} as const;

export type UnmatchedReason = (typeof UnmatchedReason)[keyof typeof UnmatchedReason];

/**
 * A fill or subdivision part that no declaration and no auto-match rule placed.
 * Derived, never stored.
 */
export class UnmatchedLeg {
  readonly fillId: string;
  readonly partId: string | null;
  readonly reason: UnmatchedReason;
  readonly accountKey: string;
  readonly instrument: Instrument;
  readonly quantity: Decimal;
  readonly fill: Fill;

  constructor(
    fill: Fill,
    partId: string | null,
    reason: UnmatchedReason,
    quantity: Decimal,
  ) {
    this.fill = fill;
    this.fillId = fill.id;
    this.partId = partId;
    this.reason = reason;
    this.accountKey = fill.accountKey;
    this.instrument = fill.instrument;
    this.quantity = quantity;
  }

  get id(): string {
    return this.partId === null ? this.fillId : `${this.fillId}#${this.partId}`;
  }
}
