import { Contract } from "../contract.ts";
import { Decimal } from "../decimal.ts";
import type { CalendarDate, Instant } from "../instant.ts";
import type { BookSnapshot } from "../position-book.ts";
import { easternWallTimeMs, isHalfDay, zonedDateOf, EASTERN_ZONE } from "../zoned-time.ts";

export type SessionCloseStatus = "price" | "not-yet" | "wrong-day" | "missing";

export interface SessionClose {
  readonly symbol: string;
  readonly status: SessionCloseStatus;
  /** The regular-session close, only when status is "price". */
  readonly price: Decimal | null;
  readonly timeMs: number | null;
}

interface CloseRow {
  readonly price: number | null;
  readonly timeMs: number | null;
}

/** One captured close: the first valid regular-session close seen for a symbol and date. */
export interface StoredClose {
  readonly price: string;
  readonly timeMs: number;
  readonly source: "quote" | "price-history";
}

/** A settlement close the book needs: the underlying (SPX for SPXW) on the expiration date. */
export interface CloseNeed {
  readonly symbol: string;
  readonly date: CalendarDate;
}

/** One already-parsed session-close quote. The host adapter fills this. */
export interface SessionQuoteTick {
  readonly symbol: string;
  readonly price: number | null;
  readonly timeMs: number | null;
}

/** One already-parsed daily candle. Dated by its Eastern session date. */
export interface HistoryCandle {
  readonly symbol: string;
  readonly close: number;
  readonly datetimeMs: number;
}

export const CLOSE_STORE_KIND = "session-closes";
/** Captured closes older than this are dropped when the store is rewritten. */
const CLOSE_STORE_KEEP_DAYS = 400;
const DAY_MS = 86_400_000;

/** Underlyings and dates of open options past their 16:15 ET cutoff, one per symbol and date. */
export function closeNeeds(snapshot: BookSnapshot, asOf: Instant): CloseNeed[] {
  const seen = new Map<string, CloseNeed>();
  for (const intent of snapshot.intents) {
    if (intent.state !== "open") continue;
    const contract = intent.instrument;
    if (!(contract instanceof Contract) || !contract.cutoffReached(asOf)) continue;
    const symbol = contract.settlementSymbol();
    if (symbol === null) continue;
    const need = { symbol: normalize(symbol), date: contract.expiration };
    seen.set(storeKey(need.symbol, need.date), need);
  }
  return [...seen.values()].sort((a, b) => storeKey(a.symbol, a.date).localeCompare(storeKey(b.symbol, b.date)));
}

function storeKey(symbol: string, date: CalendarDate): string {
  return `${normalize(symbol)}|${date.toString()}`;
}

/**
 * The regular-session close of an underlying on one day, from parsed quote
 * ticks and captured closes. Like QuoteBook, but for settlement.
 *
 * Responsibility: say whether a parsed quote carries that day's regular close.
 * A price whose trade time is before 15:59 ET (12:59 on a half day) on that
 * date is not-yet; one from a later date is wrong-day; no usable row is missing.
 */
export class SessionCloseBook {
  private readonly rows = new Map<string, CloseRow>();
  private readonly stored = new Map<string, StoredClose>();
  private readonly history = new Map<string, StoredClose>();

  static fromParts(
    quotes: readonly SessionQuoteTick[],
    store: string | null = null,
    history: readonly HistoryCandle[] = [],
  ): SessionCloseBook {
    const book = new SessionCloseBook();
    for (const tick of quotes) book.addQuoteTick(tick);
    book.loadStore(store);
    for (const candle of history) book.addHistoryCandle(candle);
    return book;
  }

  /**
   * Needed closes that are not captured and whose date is before today
   * (Eastern): a quote can no longer give that day's close.
   */
  historyNeeds(needs: readonly CloseNeed[], nowMs: number): CloseNeed[] {
    const today = zonedDateOf(EASTERN_ZONE, nowMs);
    return needs.filter((n) => !this.stored.has(storeKey(n.symbol, n.date)) && n.date.compare(today) < 0);
  }

  /** Needs not captured yet: these get a quote request (the most recent session's close). */
  uncaptured(needs: readonly CloseNeed[]): CloseNeed[] {
    return needs.filter((n) => !this.stored.has(storeKey(n.symbol, n.date)));
  }

  /**
   * The store with the first valid close for each need added (never replaced),
   * from the quote ticks first, else the price history. Entries older than
   * the keep window are dropped. Returns null when nothing changed.
   */
  capture(needs: readonly CloseNeed[], nowMs: number): string | null {
    let changed = false;
    for (const need of needs) {
      const key = storeKey(need.symbol, need.date);
      if (this.stored.has(key)) continue;
      const fromQuote = this.closeFromQuotes(need.symbol, need.date);
      if (fromQuote.status === "price" && fromQuote.price !== null && fromQuote.timeMs !== null) {
        this.stored.set(key, { price: fromQuote.price.toString(), timeMs: fromQuote.timeMs, source: "quote" });
        changed = true;
        continue;
      }
      const fromHistory = this.history.get(key);
      if (fromHistory) {
        this.stored.set(key, fromHistory);
        changed = true;
      }
    }
    const oldest = zonedDateOf(EASTERN_ZONE, nowMs - CLOSE_STORE_KEEP_DAYS * DAY_MS).toString();
    for (const key of [...this.stored.keys()]) {
      const date = key.split("|")[1] ?? "";
      if (date < oldest) {
        this.stored.delete(key);
        changed = true;
      }
    }
    return changed ? this.serializeStore() : null;
  }

  serializeStore(): string {
    const closes: Record<string, StoredClose> = {};
    for (const key of [...this.stored.keys()].sort()) {
      const row = this.stored.get(key);
      if (row) closes[key] = row;
    }
    return JSON.stringify({ v: 1, kind: CLOSE_STORE_KIND, closes });
  }

  private loadStore(store: string | null): void {
    if (store === null) return;
    let json: unknown;
    try {
      json = JSON.parse(store);
    } catch {
      return;
    }
    if (typeof json !== "object" || json === null) return;
    const doc = json as { v?: unknown; kind?: unknown; closes?: unknown };
    if (doc.v !== 1 || doc.kind !== CLOSE_STORE_KIND || typeof doc.closes !== "object" || doc.closes === null) return;
    for (const [key, raw] of Object.entries(doc.closes as Record<string, unknown>)) {
      if (!/^[^|]+\|\d{4}-\d{2}-\d{2}$/.test(key) || typeof raw !== "object" || raw === null) continue;
      const r = raw as { price?: unknown; timeMs?: unknown; source?: unknown };
      if (typeof r.price !== "string" || typeof r.timeMs !== "number" || !Number.isFinite(r.timeMs)) continue;
      let price: Decimal;
      try {
        price = Decimal.parse(r.price);
      } catch {
        continue;
      }
      if (!price.isPositive()) continue;
      this.stored.set(key, { price: price.toString(), timeMs: r.timeMs, source: r.source === "price-history" ? "price-history" : "quote" });
    }
  }

  /** One daily candle, dated by its Eastern date. The first candle for a symbol and date wins. */
  addHistoryCandle(candle: HistoryCandle): void {
    if (!(candle.close > 0) || !Number.isFinite(candle.close) || !Number.isFinite(candle.datetimeMs)) return;
    const date = zonedDateOf(EASTERN_ZONE, candle.datetimeMs);
    const key = storeKey(candle.symbol, date);
    if (!this.history.has(key)) {
      const closeAt = isHalfDay(date) ? easternWallTimeMs(date, 13, 0) : easternWallTimeMs(date, 16, 0);
      this.history.set(key, { price: Decimal.fromJsonNumber(candle.close).toString(), timeMs: closeAt, source: "price-history" });
    }
  }

  addQuoteTick(tick: SessionQuoteTick): void {
    this.rows.set(normalize(tick.symbol), { price: tick.price, timeMs: tick.timeMs });
  }

  /** The close for a symbol on a date: a captured close first, else the quote ticks. */
  closeOn(symbol: string, date: CalendarDate): SessionClose {
    const stored = this.stored.get(storeKey(symbol, date));
    if (stored) return { symbol, status: "price", price: Decimal.parse(stored.price), timeMs: stored.timeMs };
    return this.closeFromQuotes(symbol, date);
  }

  private closeFromQuotes(symbol: string, date: CalendarDate): SessionClose {
    const row = this.rows.get(normalize(symbol));
    if (!row || row.price === null || row.timeMs === null || row.price <= 0) {
      return { symbol, status: "missing", price: null, timeMs: row?.timeMs ?? null };
    }
    const tradeDate = zonedDateOf(EASTERN_ZONE, row.timeMs);
    const order = tradeDate.compare(date);
    if (order > 0) return { symbol, status: "wrong-day", price: null, timeMs: row.timeMs };
    if (order < 0) return { symbol, status: "not-yet", price: null, timeMs: row.timeMs };
    const closeAt = isHalfDay(date) ? easternWallTimeMs(date, 12, 59) : easternWallTimeMs(date, 15, 59);
    if (row.timeMs < closeAt) return { symbol, status: "not-yet", price: null, timeMs: row.timeMs };
    return { symbol, status: "price", price: Decimal.fromJsonNumber(row.price), timeMs: row.timeMs };
  }
}

function normalize(symbol: string): string {
  return symbol.replace(/\s+/g, "").toUpperCase();
}
