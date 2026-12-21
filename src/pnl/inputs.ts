import type { Completeness } from "../completeness.ts";
import type { Fill } from "../fill.ts";
import { Instant } from "../instant.ts";
import { Order } from "../order.ts";
import type { ReportingWindow } from "../pacific-time.ts";
import { PositionBook, type BookSnapshot } from "../position-book.ts";
import { parseResolutions, type ResolutionsRead } from "../resolutions.ts";

/** One account the P&L report can cover. Completeness is supplied by the desk boundary. */
export interface DeskAccount {
  readonly accountHash: string;
  readonly mask: string;
  readonly lastSyncMs: number | null;
  completeness(window: ReportingWindow, lookbackStartMs: number, nowMs: number): Completeness;
}

/** A tape record the matcher did not turn into a fill. */
export interface ExcludedRow {
  readonly reason: string;
}

/** One derived desk: fills, declarations, and the accounts they came from. */
export interface LoadedDesk {
  readonly accounts: readonly DeskAccount[];
  readonly unreadableLedgers: number;
  readonly fills: readonly Fill[];
  readonly excluded: readonly ExcludedRow[];
  readonly unverifiedActivityIds: ReadonlySet<string>;
  readonly resolutions: ResolutionsRead;
  readonly book: PositionBook;
  readonly snapshot: BookSnapshot;
  readonly masks: ReadonlyMap<string, string>;
}

export interface DeskLoadInput {
  readonly nowMs: number;
  readonly accounts: readonly DeskAccount[];
  readonly unreadableLedgers: number;
  readonly fills: readonly Fill[];
  readonly excluded: readonly ExcludedRow[];
  readonly unverifiedActivityIds: ReadonlySet<string>;
  readonly declarations: string | null;
  readonly masks: ReadonlyMap<string, string>;
}

/**
 * Derive a desk from already-parsed fills and declarations. Orders are known
 * only by id. Stored declarations are replayed as they are.
 */
export function loadDeskFromFills(input: DeskLoadInput): LoadedDesk {
  const resolutions = parseResolutions(input.declarations);
  const book = new PositionBook();
  const orders = new Map<string, string | null>();
  for (const fill of input.fills) {
    book.addFill(fill);
    if (fill.orderId) {
      const existing = orders.get(fill.orderId);
      if (existing === undefined) orders.set(fill.orderId, fill.instrumentKey());
      else if (existing !== fill.instrumentKey()) orders.set(fill.orderId, null);
    }
  }
  for (const [id, instrumentKey] of orders) book.addOrder(new Order(id, "UNKNOWN", null, instrumentKey));
  book.loadDeclarations(resolutions.declarations);
  const snapshot = book.derive(Instant.fromEpochMs(input.nowMs).toISOString());
  return {
    accounts: input.accounts,
    unreadableLedgers: input.unreadableLedgers,
    fills: input.fills,
    excluded: input.excluded,
    unverifiedActivityIds: input.unverifiedActivityIds,
    resolutions,
    book,
    snapshot,
    masks: input.masks,
  };
}
