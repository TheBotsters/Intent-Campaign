import { Contract } from "./contract.ts";
import { Decimal } from "./decimal.ts";
import { DomainError } from "./domain-error.ts";
import { Instant } from "./instant.ts";
import { IntentType } from "./intent-type.ts";
import { Money } from "./money.ts";
import { Stock, type Instrument } from "./stock.ts";

export const FillOrigin = {
  Trade: "trade",
  Expiration: "expiration",
  Assignment: "assignment",
  UnclassifiedDelivery: "unclassified-delivery",
} as const;

export type FillOrigin = (typeof FillOrigin)[keyof typeof FillOrigin];

export const PositionEffect = {
  Opening: "opening",
  Closing: "closing",
  Automatic: "automatic",
  Unknown: "unknown",
} as const;

export type PositionEffect = (typeof PositionEffect)[keyof typeof PositionEffect];

export const Side = {
  Buy: "buy",
  Sell: "sell",
} as const;

export type Side = (typeof Side)[keyof typeof Side];

export interface FillFacts {
  readonly id: string;
  readonly activityId: string;
  readonly itemIndex: number;
  readonly instrument: Instrument;
  readonly side: Side;
  readonly effect: PositionEffect;
  readonly quantity: Decimal;
  readonly price: Money;
  readonly fees: Money;
  readonly time: Instant;
  readonly orderId: string | null;
  readonly origin: FillOrigin;
  readonly description: string;
  readonly accountKey: string;
}

/**
 * What this fill does to an Intent. Fill answers this; the matcher does not
 * re-interpret raw broker fields.
 */
export type FillRole =
  | { readonly kind: "open"; readonly intentType: IntentType }
  | { readonly kind: "close"; readonly intentType: IntentType }
  | { readonly kind: "outside-default" }
  | { readonly kind: "unknown-effect" }
  | { readonly kind: "unclassified" };

/**
 * An executed quantity, price, and fees on one contract or stock symbol
 * in one account. Declarations are stored on the book, not on the fill.
 *
 * There is no Leg type. A fill is already one executed leg of an order.
 * See docs/object-model.md.
 */
export class Fill {
  private readonly facts: FillFacts;

  private constructor(facts: FillFacts) {
    this.facts = facts;
  }

  static fromFacts(facts: FillFacts): Fill {
    if (!facts.quantity.isPositive()) {
      throw new DomainError(`fill ${facts.id} quantity must be positive`);
    }
    if (facts.price.amount.isNegative()) {
      throw new DomainError(`fill ${facts.id} price is negative`);
    }
    if (facts.fees.amount.isNegative()) {
      throw new DomainError(`fill ${facts.id} fees are negative`);
    }
    if (facts.price.currency !== facts.fees.currency) {
      throw new DomainError(`fill ${facts.id} currency mismatch`);
    }
    if (facts.accountKey.trim().length === 0) {
      throw new DomainError(`fill ${facts.id} account key is empty`);
    }
    return new Fill(facts);
  }

  get id(): string {
    return this.facts.id;
  }
  get activityId(): string {
    return this.facts.activityId;
  }
  get itemIndex(): number {
    return this.facts.itemIndex;
  }
  get instrument(): Instrument {
    return this.facts.instrument;
  }
  get side(): Side {
    return this.facts.side;
  }
  get effect(): PositionEffect {
    return this.facts.effect;
  }
  get quantity(): Decimal {
    return this.facts.quantity;
  }
  get price(): Money {
    return this.facts.price;
  }
  get fees(): Money {
    return this.facts.fees;
  }
  get time(): Instant {
    return this.facts.time;
  }
  get orderId(): string | null {
    return this.facts.orderId;
  }
  get origin(): FillOrigin {
    return this.facts.origin;
  }
  get description(): string {
    return this.facts.description;
  }
  get accountKey(): string {
    return this.facts.accountKey;
  }

  instrumentKey(): string {
    return this.facts.instrument.key();
  }

  groupKey(): string {
    return `${this.facts.accountKey}\0${this.instrumentKey()}`;
  }

  notional(): Money {
    const multiplier = this.facts.instrument instanceof Contract
      ? this.facts.instrument.multiplier
      : 1n;
    return this.facts.price.extended(this.facts.quantity, multiplier);
  }

  multiplier(): bigint {
    return this.facts.instrument instanceof Contract
      ? this.facts.instrument.multiplier
      : 1n;
  }

  /**
   * The default matching role. Unknown and unclassified fills do not open
   * or close anything. Short stock is outside the four rules.
   */
  role(): FillRole {
    if (this.facts.origin === FillOrigin.UnclassifiedDelivery) {
      return { kind: "unclassified" };
    }
    if (this.facts.origin === FillOrigin.Expiration) {
      if (!this.facts.price.amount.isZero() || !(this.facts.instrument instanceof Contract)) {
        return { kind: "unclassified" };
      }
      return closeRole(this.facts.side);
    }
    if (this.facts.origin === FillOrigin.Assignment) {
      if (this.facts.instrument instanceof Stock) {
        if (this.facts.side === Side.Buy) {
          return { kind: "open", intentType: IntentType.LongStock };
        }
        return { kind: "outside-default" };
      }
      return closeRole(this.facts.side);
    }
    if (
      this.facts.effect === PositionEffect.Unknown ||
      this.facts.effect === PositionEffect.Automatic
    ) {
      return { kind: "unknown-effect" };
    }
    return tradeRole(this.facts.instrument, this.facts.side, this.facts.effect);
  }

  static compare(left: Fill, right: Fill): number {
    const byTime = left.time.compare(right.time);
    if (byTime !== 0) return byTime;
    const byActivity = compareActivity(left.activityId, right.activityId);
    if (byActivity !== 0) return byActivity;
    return left.itemIndex - right.itemIndex;
  }

  static totalQuantity(fills: readonly Fill[]): Decimal {
    return fills.reduce((sum, fill) => sum.add(fill.quantity), Decimal.zero());
  }

  static totalFees(fills: readonly Fill[]): Money {
    const currency = fills[0]?.fees.currency ?? "USD";
    return fills.reduce((sum, fill) => sum.add(fill.fees), Money.zero(currency));
  }

  static totalNotional(fills: readonly Fill[]): Money {
    const currency = fills[0]?.price.currency ?? "USD";
    return fills.reduce((sum, fill) => sum.add(fill.notional()), Money.zero(currency));
  }
}

function closeRole(side: Side): FillRole {
  if (side === Side.Buy) return { kind: "close", intentType: IntentType.ShortOption };
  return { kind: "close", intentType: IntentType.LongOption };
}

function tradeRole(instrument: Instrument, side: Side, effect: PositionEffect): FillRole {
  const opening = effect === PositionEffect.Opening;
  if (instrument instanceof Stock) {
    if (opening && side === Side.Buy) {
      return { kind: "open", intentType: IntentType.LongStock };
    }
    if (!opening && side === Side.Sell) {
      return { kind: "close", intentType: IntentType.LongStock };
    }
    return { kind: "outside-default" };
  }
  if (opening && side === Side.Sell) {
    return { kind: "open", intentType: IntentType.ShortOption };
  }
  if (opening && side === Side.Buy) {
    return { kind: "open", intentType: IntentType.LongOption };
  }
  if (!opening && side === Side.Buy) {
    return { kind: "close", intentType: IntentType.ShortOption };
  }
  return { kind: "close", intentType: IntentType.LongOption };
}

function compareActivity(left: string, right: string): number {
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    const difference = BigInt(left) - BigInt(right);
    if (difference < 0n) return -1;
    if (difference > 0n) return 1;
    return 0;
  }
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
