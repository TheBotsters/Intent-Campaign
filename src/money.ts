import { Decimal } from "./decimal.ts";
import { DomainError } from "./domain-error.ts";

/** Currency plus an exact decimal. No conversion between currencies. */
export class Money {
  readonly amount: Decimal;
  readonly currency: string;

  constructor(amount: Decimal, currency: string) {
    this.amount = amount;
    this.currency = currency;
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new DomainError(`invalid currency: ${currency}`);
    }
  }

  static parse(amount: string, currency = "USD"): Money {
    return new Money(Decimal.parse(amount), currency);
  }

  static zero(currency = "USD"): Money {
    return new Money(Decimal.zero(), currency);
  }

  static usd(amount: string): Money {
    return Money.parse(amount, "USD");
  }

  private same(other: Money): void {
    if (this.currency !== other.currency) {
      throw new DomainError(
        `currency mismatch: ${this.currency} vs ${other.currency}`,
      );
    }
  }

  add(other: Money): Money {
    this.same(other);
    return new Money(this.amount.add(other.amount), this.currency);
  }

  sub(other: Money): Money {
    this.same(other);
    return new Money(this.amount.sub(other.amount), this.currency);
  }

  neg(): Money {
    return new Money(this.amount.neg(), this.currency);
  }

  abs(): Money {
    return new Money(this.amount.abs(), this.currency);
  }

  /** Price × quantity × contract multiplier. */
  extended(quantity: Decimal, multiplier: bigint): Money {
    if (multiplier <= 0n) {
      throw new DomainError("multiplier must be positive");
    }
    const scaled = this.amount.mul(quantity).mul(Decimal.fromBigInt(multiplier));
    return new Money(scaled, this.currency);
  }

  cmp(other: Money): -1 | 0 | 1 {
    this.same(other);
    return this.amount.cmp(other.amount);
  }

  eq(other: Money): boolean {
    return this.currency === other.currency && this.amount.eq(other.amount);
  }

  isZero(): boolean {
    return this.amount.isZero();
  }

  isNegative(): boolean {
    return this.amount.isNegative();
  }

  toString(): string {
    return `${this.amount.toString()} ${this.currency}`;
  }
}
