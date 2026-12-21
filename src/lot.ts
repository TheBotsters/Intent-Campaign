import { Decimal } from "./decimal.ts";
import { Fill } from "./fill.ts";
import { Instant } from "./instant.ts";
import { Money } from "./money.ts";

/**
 * One stock purchase kept inside a long-stock intent.
 * Cost is specific-lot, never broker average cost.
 */
export class StockLot {
  readonly fill: Fill;
  readonly shares: Decimal;
  readonly pricePaid: Money;

  constructor(fill: Fill, shares: Decimal, pricePaid: Money) {
    this.fill = fill;
    this.shares = shares;
    this.pricePaid = pricePaid;
  }

  get id(): string {
    return `lot:${this.fill.id}`;
  }

  get fillId(): string {
    return this.fill.id;
  }

  get openedAt(): Instant {
    return this.fill.time;
  }

  cost(): Money {
    return this.pricePaid.extended(this.shares, 1n);
  }
}

/**
 * LIFO from the transaction tape: later purchases first.
 * Used for manual lot assignment and tax-lot reporting.
 */
export function lotsInLifoOrder(lots: readonly StockLot[]): StockLot[] {
  return [...lots].sort((left, right) => Fill.compare(right.fill, left.fill));
}
