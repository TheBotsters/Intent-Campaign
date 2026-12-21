import { Decimal } from "./decimal.ts";
import { Fill } from "./fill.ts";
import type { Intent } from "./intent.ts";
import type { Order } from "./order.ts";

export interface MissingFillFlag {
  readonly orderId: string;
  readonly intentId: string;
}

export interface MissingFillAcceptanceRef {
  readonly orderId: string;
  readonly intentId: string;
}

/**
 * How much filled quantity the broker reported that the tape does not have
 * for this order. Null when the broker reported nothing, or when the fills
 * on the tape already cover the report. Tape quantity above the report is
 * not a shortfall.
 */
export function reportedFillShortfall(order: Order, fills: readonly Fill[]): Decimal | null {
  const have = Fill.totalQuantity(fills.filter((fill) => fill.orderId === order.id));
  return order.shortfall(have);
}

/**
 * Which intent is flagged for a missing fill.
 *
 * An order is short when its reported filled quantity is greater than the
 * fills on the tape for that order id. Each intent that contains any of
 * that order's fills is flagged. An acceptance clears only that order and
 * intent pair. Fills that sit on no intent are not flagged.
 */
export function missingFillFlags(
  orders: readonly Order[],
  fills: readonly Fill[],
  intents: readonly Intent[],
  acceptances: readonly MissingFillAcceptanceRef[] = [],
): MissingFillFlag[] {
  // Same test as reportedFillShortfall, with the fills grouped by order id once (not scanned per order).
  const byOrder = new Map<string, Fill[]>();
  for (const fill of fills) {
    if (!fill.orderId) continue;
    const list = byOrder.get(fill.orderId) ?? [];
    list.push(fill);
    byOrder.set(fill.orderId, list);
  }
  const shortIds = new Set(
    orders
      .filter((order) => order.shortfall(Fill.totalQuantity(byOrder.get(order.id) ?? [])) !== null)
      .map((order) => order.id),
  );
  const accepted = new Set(
    acceptances.map((row) => pairKey(row.orderId, row.intentId)),
  );
  const flags: MissingFillFlag[] = [];
  for (const intent of intents) {
    for (const orderId of orderIdsOf(intent)) {
      if (!shortIds.has(orderId)) continue;
      if (accepted.has(pairKey(orderId, intent.id))) continue;
      flags.push({ orderId, intentId: intent.id });
    }
  }
  flags.sort((left, right) => {
    if (left.intentId < right.intentId) return -1;
    if (left.intentId > right.intentId) return 1;
    if (left.orderId < right.orderId) return -1;
    if (left.orderId > right.orderId) return 1;
    return 0;
  });
  return flags;
}

function pairKey(orderId: string, intentId: string): string {
  return `${orderId}:${intentId}`;
}

function orderIdsOf(intent: Intent): string[] {
  const ids = new Set<string>();
  for (const leg of [...intent.openingLegs, ...intent.closingLegs, ...intent.pendingCloses]) {
    if (leg.fill.orderId) ids.add(leg.fill.orderId);
  }
  return [...ids].sort();
}
