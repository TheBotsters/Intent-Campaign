import { Decimal } from "./decimal.ts";
import { Fill } from "./fill.ts";
import { Money } from "./money.ts";

/** A fill or a subdivision part named by a match. */
export interface LegRef {
  readonly fillId: string;
  readonly partId: string | null;
}

export function legKey(fillId: string, partId: string | null): string {
  return partId === null ? fillId : `${fillId}#${partId}`;
}

export function sameLegRef(left: LegRef, right: LegRef): boolean {
  return left.fillId === right.fillId && left.partId === right.partId;
}

/**
 * A quantity assigned to an intent: either a whole fill or one subdivision part.
 * Parts keep the fill's price; fees are the pro-rata share.
 */
export class AssignedLeg {
  readonly fill: Fill;
  readonly partId: string | null;
  readonly quantity: Decimal;
  readonly price: Money;
  readonly fees: Money;

  private constructor(
    fill: Fill,
    partId: string | null,
    quantity: Decimal,
    price: Money,
    fees: Money,
  ) {
    this.fill = fill;
    this.partId = partId;
    this.quantity = quantity;
    this.price = price;
    this.fees = fees;
  }

  static whole(fill: Fill): AssignedLeg {
    return new AssignedLeg(fill, null, fill.quantity, fill.price, fill.fees);
  }

  static part(fill: Fill, partId: string, quantity: Decimal, fees: Money): AssignedLeg {
    return new AssignedLeg(fill, partId, quantity, fill.price, fees);
  }

  get id(): string {
    return legKey(this.fill.id, this.partId);
  }

  get ref(): LegRef {
    return { fillId: this.fill.id, partId: this.partId };
  }

  notional(): Money {
    return this.price.extended(this.quantity, this.fill.multiplier());
  }

  static totalQuantity(legs: readonly AssignedLeg[]): Decimal {
    return legs.reduce((sum, leg) => sum.add(leg.quantity), Decimal.zero());
  }

  static totalFees(legs: readonly AssignedLeg[]): Money {
    const currency = legs[0]?.fees.currency ?? "USD";
    return legs.reduce((sum, leg) => sum.add(leg.fees), Money.zero(currency));
  }

  static totalNotional(legs: readonly AssignedLeg[]): Money {
    const currency = legs[0]?.price.currency ?? "USD";
    return legs.reduce((sum, leg) => sum.add(leg.notional()), Money.zero(currency));
  }
}
