import { DomainError } from "./domain-error.ts";
import type { Contract } from "./contract.ts";

/**
 * A stock symbol. Section 6.1: for stock, the symbol plays the Contract's role.
 * This is not an option Contract.
 */
export class Stock {
  readonly symbol: string;

  private constructor(symbol: string) {
    this.symbol = symbol;
  }

  static of(symbol: string): Stock {
    const normalized = symbol.trim().toUpperCase();
    if (normalized.length === 0) {
      throw new DomainError("stock symbol is empty");
    }
    return new Stock(normalized);
  }

  key(): string {
    return `stk:${this.symbol}`;
  }

  sameStock(other: Stock): boolean {
    return this.symbol === other.symbol;
  }
}

export type Instrument = Contract | Stock;

export function isStock(instrument: Instrument): instrument is Stock {
  return instrument instanceof Stock;
}
