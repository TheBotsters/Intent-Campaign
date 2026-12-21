import { Decimal } from "./decimal.ts";
import { Fill } from "./fill.ts";
import type { Intent } from "./intent.ts";
import { IntentType } from "./intent-type.ts";
import { StockLot } from "./lot.ts";

/**
 * Which account, instrument, and intent type to test at one fill.
 * Short-option, long-option, and long-stock are separate. A short and a
 * long on the same contract never share a result.
 */
export interface OpenAtQuery {
  readonly accountKey: string;
  readonly instrumentKey: string;
  readonly type: IntentType;
}

/**
 * Intents of `query.type` that were open at `at`.
 *
 * An intent is open from its first opening leg until the fill that closes
 * it, regardless of any later opening legs it adds. This function does not
 * apply the "every opening leg is before the fill" test. A caller that
 * wants to close an intent checks that separately: the intent must still
 * be open in the walk, every opening leg must be strictly before the fill,
 * and the counts must be equal.
 *
 * Tie rule, Fill.compare (time, then activity id, then item index), the
 * same comparisons the previous private `wasOpenAt` used:
 *
 * - The first opening leg starts the window when
 *   `Fill.compare(firstOpening, at) <= 0`. The leg is at or before `at`.
 *   A tie (`=== 0`) counts as open.
 * - The intent was not closed before `at` when it has no closing leg and
 *   no parked close, or its latest close satisfies
 *   `Fill.compare(latestClose, at) >= 0`. The close is at or after `at`.
 *   A tie (`=== 0`) means the intent was still open at `at`. A close
 *   strictly before `at` (`< 0`) means it was not open. A manual match
 *   that closes the intent later (the closing fill compares `> 0`) leaves
 *   it open at `at`.
 * - A missing-fill hold sets the intent open and parks the closing legs
 *   on `pendingCloses`. Those parked closes are still the fills that
 *   closed it. The latest close is the latest of the closing legs and
 *   `pendingCloses` together. The intent is open before that parked close
 *   and not open after it. A tie with the parked close leaves it open.
 *
 * A straddling intent, with opening legs on both sides of `at`, is open
 * at `at` when the first opening leg is at or before `at` and it was not
 * closed before `at`.
 */
export function openIntentsAt(
  intents: readonly Intent[],
  query: OpenAtQuery,
  at: Fill,
): Intent[] {
  return intents.filter(
    (intent) =>
      intent.type === query.type &&
      intent.accountKey === query.accountKey &&
      intent.instrument.key() === query.instrumentKey &&
      wasOpenAt(intent, at),
  );
}

/**
 * Opening-leg quantity whose fill is at or before `at`.
 *
 * Tie: `Fill.compare(leg.fill, at) <= 0` counts the leg, the same ordering
 * `openIntentsAt` uses for the first opening leg. A later opening leg is
 * left out. This is not the open-window test and does not look at closes.
 */
export function openingQuantityAt(intent: Intent, at: Fill): Decimal {
  return intent.openingLegs.reduce((sum, leg) => {
    if (Fill.compare(leg.fill, at) > 0) return sum;
    return sum.add(leg.quantity);
  }, Decimal.zero());
}

/**
 * Stock lots open at `at`, built on `openIntentsAt` for long-stock.
 *
 * A lot counts only when its buy fill is at or before `at`
 * (`Fill.compare(buy, at) <= 0`; a tie counts) and that function says the
 * lot's intent was open at `at`. A later buy on a straddling intent does
 * not count. This does not apply the "every opening leg is before the
 * fill" test.
 */
export function openLotsAt(
  intents: readonly Intent[],
  query: { readonly accountKey: string; readonly instrumentKey: string },
  at: Fill,
): { readonly intent: Intent; readonly lot: StockLot }[] {
  const open = openIntentsAt(
    intents,
    { accountKey: query.accountKey, instrumentKey: query.instrumentKey, type: IntentType.LongStock },
    at,
  );
  const found: { intent: Intent; lot: StockLot }[] = [];
  for (const intent of open) {
    for (const leg of intent.openingLegs) {
      if (Fill.compare(leg.fill, at) > 0) continue;
      found.push({ intent, lot: new StockLot(leg.fill, leg.quantity, leg.price) });
    }
  }
  return found;
}

/**
 * The window `openIntentsAt` uses. Kept private so callers cannot grow a
 * second copy.
 *
 * A missing-fill hold leaves `state` open and moves the closing legs onto
 * `pendingCloses`. Those parked fills are still the close: the intent was
 * closed before `at` when the latest of the closing legs and
 * `pendingCloses` is strictly before `at`. State open with no closing leg
 * and no parked close means it was not closed.
 */
function wasOpenAt(intent: Intent, at: Fill): boolean {
  const earliest = firstOpening(intent);
  if (!earliest) return false;
  if (Fill.compare(earliest.fill, at) > 0) return false;
  const latest = lastClose(intent);
  if (!latest) return true;
  return Fill.compare(latest.fill, at) >= 0;
}

function firstOpening(intent: Intent) {
  const legs = intent.openingLegs;
  const first = legs[0];
  if (!first) return null;
  return legs.reduce(
    (best, leg) => (Fill.compare(leg.fill, best.fill) < 0 ? leg : best),
    first,
  );
}

function lastClose(intent: Intent) {
  const legs = [...intent.closingLegs, ...intent.pendingCloses];
  const first = legs[0];
  if (!first) return null;
  return legs.reduce(
    (best, leg) => (Fill.compare(leg.fill, best.fill) > 0 ? leg : best),
    first,
  );
}
