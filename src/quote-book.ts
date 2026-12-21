import { Contract } from "./contract.ts";
import { Decimal } from "./decimal.ts";
import { Money } from "./money.ts";
import { Quote } from "./quote.ts";
import type { Instrument } from "./stock.ts";

/** A quote older than this is shown as stale (its mark is still shown, labeled). */
export const QUOTE_STALE_MS = 15 * 60 * 1000;

export type MarkState = "ok" | "stale" | "missing" | "invalid";

export interface QuoteLookup {
  readonly quote: Quote | null;
  readonly state: MarkState;
  readonly quoteTimeMs: number | null;
  readonly symbol: string;
}

/** One already-parsed quote tick. The host adapter fills this; the book does not read broker JSON. */
export interface QuoteTick {
  readonly symbol: string;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly timeMs: number | null;
}

interface QuoteRow {
  readonly bid: number | null;
  readonly ask: number | null;
  readonly timeMs: number | null;
}

export interface QuoteRequestSpec {
  readonly method: "GET";
  readonly path: string;
  readonly query: readonly (readonly [string, string])[];
}

/**
 * Quotes the host fetched, keyed by symbol.
 *
 * Responsibility: turn parsed quote ticks into Quote objects for marks,
 * and say when a quote is missing, invalid (no ask, or bid above ask), or
 * stale. The core never fetches.
 */
export class QuoteBook {
  private readonly rows = new Map<string, QuoteRow>();

  static fromTicks(ticks: readonly QuoteTick[]): QuoteBook {
    const book = new QuoteBook();
    for (const tick of ticks) book.addTick(tick);
    return book;
  }

  /** Symbol the desk asks for, for one instrument. */
  static symbolFor(instrument: Instrument): string | null {
    if (instrument instanceof Contract) return instrument.quoteSymbol();
    return instrument.symbol;
  }

  addTick(tick: QuoteTick): void {
    this.rows.set(normalize(tick.symbol), {
      bid: tick.bid,
      ask: tick.ask,
      timeMs: tick.timeMs,
    });
  }

  get size(): number {
    return this.rows.size;
  }

  lookup(instrument: Instrument, nowMs: number): QuoteLookup {
    const symbol = QuoteBook.symbolFor(instrument) ?? "";
    const row = symbol.length > 0 ? this.rows.get(normalize(symbol)) : undefined;
    if (!row) return { quote: null, state: "missing", quoteTimeMs: null, symbol };
    if (row.bid === null || row.ask === null || row.bid < 0 || row.ask <= 0 || row.bid > row.ask) {
      return { quote: null, state: "invalid", quoteTimeMs: row.timeMs, symbol };
    }
    const quote = new Quote(instrument.key(), money(row.bid), money(row.ask));
    const stale = row.timeMs === null || nowMs - row.timeMs > QUOTE_STALE_MS;
    return { quote, state: stale ? "stale" : "ok", quoteTimeMs: row.timeMs, symbol };
  }
}

function normalize(symbol: string): string {
  return symbol.replace(/\s+/g, "").toUpperCase();
}

function money(value: number): Money {
  return new Money(Decimal.fromJsonNumber(value), "USD");
}
