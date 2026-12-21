/**
 * Whether a report window's figures for one account can be taken as final.
 * The tape coverage rules that fill this live at the desk boundary; P&L
 * reports only read the result.
 */

/** A half-open UTC span [startMs, endMs). */
export interface Span {
  readonly startMs: number;
  readonly endMs: number;
}

export type CompletenessState = "complete" | "provisional" | "incomplete";

export interface Completeness {
  readonly state: CompletenessState;
  /** Never read at all, from the lookback start to the window end (or now). */
  readonly unreadSpans: readonly Span[];
  /** Days never read, rounded up. */
  readonly unreadDays: number;
  /** Some unread span lies before the window: an open for a close in the window may be missing. */
  readonly gapBeforeWindow: boolean;
  /** Read inside the window, but less than the settle lag ago. */
  readonly untrustedSpans: readonly Span[];
}
