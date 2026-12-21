import { Contract } from "../contract.ts";
import { Decimal } from "../decimal.ts";
import type { Instant } from "../instant.ts";
import type { Intent } from "../intent.ts";
import { IntentType } from "../intent-type.ts";
import { Money } from "../money.ts";
import type { SessionCloseBook, SessionCloseStatus } from "./session-close-book.ts";

/** The smallest out-of-the-money distance for an equity presumption, in dollars. */
export const OTM_BUFFER_MIN = Decimal.parse("0.05");
/** The out-of-the-money distance as a fraction of strike (0.25%). The larger of the two applies. */
export const OTM_BUFFER_FRACTION = Decimal.parse("0.0025");

export type Assessment =
  | { readonly kind: "not-yet" }
  | { readonly kind: "presumed-worthless"; readonly symbol: string; readonly close: Decimal }
  | { readonly kind: "presumed-cash-settled"; readonly symbol: string; readonly close: Decimal; readonly cash: Money }
  | { readonly kind: "pending-assignment"; readonly reason: "pending-assignment" | "pending-exercise"; readonly symbol: string; readonly close: Decimal }
  | { readonly kind: "pending-index"; readonly reason: "awaiting-settlement-print" }
  | { readonly kind: "awaiting-close"; readonly symbol: string; readonly status: SessionCloseStatus };

/**
 * Whether a still-open option is presumed settled. Long and short alike
 * (decision 2, Dec 14 2026). Pure: it never closes an intent and never
 * creates a Fill; a Schwab row that posts later replaces the presumption.
 *
 * Before 16:15 ET on the expiration date: not-yet.
 * Equity or ETF options: presumed expired at $0 only when the underlying's
 * regular-session close is out of the money by more than the larger of
 * $0.05 and 0.25% of strike. In the money or inside the buffer: pending
 * assignment (short) or pending exercise (long).
 * SPXW: cash-settled against that day's SPX close; out of the money or at
 * the money at $0, in the money at intrinsic (decision 3).
 * SPX monthly, NDX, RUT, VIX and other index roots: never presumed.
 * No usable session close: awaiting-close. Nothing is presumed.
 */
export const SettlementPolicy = {
  assess(intent: Intent, asOf: Instant, closes: SessionCloseBook): Assessment {
    const contract = intent.instrument;
    if (!(contract instanceof Contract) || intent.state !== "open") return { kind: "not-yet" };
    if (!contract.cutoffReached(asOf)) return { kind: "not-yet" };
    const style = contract.settlement();
    if (style === "index-other") return { kind: "pending-index", reason: "awaiting-settlement-print" };
    const symbol = contract.settlementSymbol();
    if (symbol === null) return { kind: "pending-index", reason: "awaiting-settlement-print" };
    const session = closes.closeOn(symbol, contract.expiration);
    if (session.status !== "price" || session.price === null) {
      return { kind: "awaiting-close", symbol, status: session.status };
    }
    const close = session.price;
    const intrinsic = contract.right === "call" ? close.sub(contract.strike) : contract.strike.sub(close);
    if (style === "index-pm") {
      if (!intrinsic.isPositive()) return { kind: "presumed-worthless", symbol, close };
      return { kind: "presumed-cash-settled", symbol, close, cash: new Money(intrinsic, "USD") };
    }
    const fraction = contract.strike.mul(OTM_BUFFER_FRACTION);
    const buffer = fraction.cmp(OTM_BUFFER_MIN) > 0 ? fraction : OTM_BUFFER_MIN;
    // Out of the money by more than the buffer: intrinsic < -buffer.
    if (intrinsic.cmp(buffer.neg()) < 0) return { kind: "presumed-worthless", symbol, close };
    return {
      kind: "pending-assignment",
      reason: intent.type === IntentType.LongOption ? "pending-exercise" : "pending-assignment",
      symbol,
      close,
    };
  },
};
