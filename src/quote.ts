import { Decimal } from "./decimal.ts";
import { DomainError } from "./domain-error.ts";
import { Money } from "./money.ts";

/**
 * A quote supplied by the caller. The core never fetches one.
 * Mid is the bid/ask midpoint.
 */
export class Quote {
  readonly instrumentKey: string;
  readonly bid: Money;
  readonly ask: Money;

  constructor(instrumentKey: string, bid: Money, ask: Money) {
    this.instrumentKey = instrumentKey;
    this.bid = bid;
    this.ask = ask;
    if (bid.currency !== ask.currency) {
      throw new DomainError("quote currencies differ");
    }
    if (bid.amount.isNegative() || ask.amount.isNegative()) {
      throw new DomainError("quote price is negative");
    }
    if (bid.amount.cmp(ask.amount) > 0) {
      throw new DomainError("bid is above ask");
    }
  }

  /**
   * Bid/ask midpoint.
   * TODO(design): an odd sum of scaled units drops the half-minor (scale 8,
   * 5e-9 of the currency unit) by truncating toward zero. Prices are
   * non-negative, so this never rounds up.
   */
  mid(): Money {
    const minor = (this.bid.amount.minor + this.ask.amount.minor) / 2n;
    return new Money(Decimal.fromMinor(minor), this.bid.currency);
  }
}
