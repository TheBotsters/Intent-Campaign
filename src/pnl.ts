import { DomainError } from "./domain-error.ts";
import { Money } from "./money.ts";

/**
 * Realized profit. Gross and fees stay separate; net is gross minus fees.
 * A zero P&L is a real sum. A missing mark is null, not a zero P&L.
 */
export class Pnl {
  readonly gross: Money;
  readonly fees: Money;
  readonly net: Money;

  constructor(gross: Money, fees: Money, net: Money) {
    this.gross = gross;
    this.fees = fees;
    this.net = net;
    if (gross.currency !== fees.currency || gross.currency !== net.currency) {
      throw new DomainError("Pnl currency mismatch");
    }
  }

  static zero(currency = "USD"): Pnl {
    const zero = Money.zero(currency);
    return new Pnl(zero, zero, zero);
  }

  static fromGrossAndFees(gross: Money, fees: Money): Pnl {
    return new Pnl(gross, fees, gross.sub(fees));
  }

  add(other: Pnl): Pnl {
    return new Pnl(
      this.gross.add(other.gross),
      this.fees.add(other.fees),
      this.net.add(other.net),
    );
  }

  isZero(): boolean {
    return this.gross.isZero() && this.fees.isZero() && this.net.isZero();
  }
}
