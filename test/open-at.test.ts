import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AssignedLeg,
  CalendarDate,
  CloseReason,
  Contract,
  Decimal,
  Fill,
  FillOrigin,
  Instant,
  Intent,
  IntentType,
  Money,
  PositionEffect,
  Side,
  Stock,
  openIntentsAt,
  openLotsAt,
  openingQuantityAt,
} from "../src/index.ts";

const ACCOUNT = "000000049001";
const OTHER = "000000049002";
const CALL = Contract.of({
  underlying: "NVDA",
  right: "call",
  expiration: CalendarDate.parse("2026-07-17"),
  strike: Decimal.parse("100"),
  multiplier: 100n,
});
const STOCK = Stock.of("AMZN");

function fill(args: {
  id: string;
  activityId: string;
  itemIndex?: number;
  time: string;
  instrument?: Contract | Stock;
  side?: Side;
  effect?: PositionEffect;
  quantity?: string;
  accountKey?: string;
}): Fill {
  const instrument = args.instrument ?? CALL;
  return Fill.fromFacts({
    id: args.id,
    activityId: args.activityId,
    itemIndex: args.itemIndex ?? 0,
    instrument,
    side: args.side ?? (instrument instanceof Stock ? Side.Buy : Side.Sell),
    effect: args.effect ?? PositionEffect.Opening,
    quantity: Decimal.parse(args.quantity ?? "1"),
    price: Money.usd("1"),
    fees: Money.usd("0"),
    time: Instant.parse(args.time),
    orderId: null,
    origin: FillOrigin.Trade,
    description: "synthetic",
    accountKey: args.accountKey ?? ACCOUNT,
  });
}

function shortIntent(opens: readonly Fill[], closes: readonly Fill[] = []): Intent {
  const opened = Intent.open({
    id: `intent:${opens.map((row) => row.id).join("+")}`,
    type: IntentType.ShortOption,
    instrument: CALL,
    accountKey: opens[0]?.accountKey ?? ACCOUNT,
    opens: opens.map((row) => AssignedLeg.whole(row)),
  });
  if (closes.length === 0) return opened;
  return opened.closeWith(
    closes.map((row) => AssignedLeg.whole(row)),
    CloseReason.ManualMatch,
  );
}

function longIntent(opens: readonly Fill[]): Intent {
  const first = opens[0];
  assert.ok(first);
  return Intent.open({
    id: `long:${first.id}`,
    type: IntentType.LongOption,
    instrument: CALL,
    accountKey: first.accountKey,
    opens: opens.map((row) => AssignedLeg.whole(row)),
  });
}

function stockIntent(opens: readonly Fill[], closes: readonly Fill[] = []): Intent {
  const first = opens[0];
  assert.ok(first);
  const opened = Intent.open({
    id: `stock:${opens.map((row) => row.id).join("+")}`,
    type: IntentType.LongStock,
    instrument: STOCK,
    accountKey: first.accountKey,
    opens: opens.map((row) => AssignedLeg.whole(row)),
  });
  if (closes.length === 0) return opened;
  return opened.closeWith(
    closes.map((row) => AssignedLeg.whole(row)),
    CloseReason.ManualMatch,
  );
}

const query = {
  accountKey: ACCOUNT,
  instrumentKey: CALL.key(),
  type: IntentType.ShortOption,
};

describe("openIntentsAt", () => {
  const at = fill({ id: "at", activityId: "50", time: "2026-06-01T15:00:00Z", effect: PositionEffect.Closing, side: Side.Buy });

  it("starts at the first opening leg and keeps a straddling intent", () => {
    const early = fill({ id: "early", activityId: "1", time: "2026-06-01T14:30:00Z", quantity: "3" });
    const later = fill({ id: "later", activityId: "9", time: "2026-06-02T14:00:00Z", quantity: "2" });
    const intent = shortIntent([early, later]);
    const open = openIntentsAt([intent], query, at);
    assert.deepEqual(open.map((row) => row.id), [intent.id]);
    assert.equal(openingQuantityAt(intent, at).toString(), "3");
  });

  it("excludes an intent whose first opening leg is after the fill", () => {
    const later = fill({ id: "later", activityId: "9", time: "2026-06-02T14:00:00Z" });
    const intent = shortIntent([later]);
    assert.deepEqual(openIntentsAt([intent], query, at), []);
  });

  it("keeps an intent closed at the fill and drops one closed before it", () => {
    const openFill = fill({ id: "o", activityId: "1", time: "2026-06-01T14:00:00Z" });
    const closeAt = fill({
      id: "c-at",
      activityId: "50",
      time: "2026-06-01T15:00:00Z",
      effect: PositionEffect.Closing,
      side: Side.Buy,
    });
    const closeBefore = fill({
      id: "c-before",
      activityId: "2",
      time: "2026-06-01T14:30:00Z",
      effect: PositionEffect.Closing,
      side: Side.Buy,
    });
    const closeAfter = fill({
      id: "c-after",
      activityId: "8",
      time: "2026-06-01T18:00:00Z",
      effect: PositionEffect.Closing,
      side: Side.Buy,
    });
    const tied = shortIntent([openFill], [closeAt]);
    const already = shortIntent(
      [fill({ id: "o2", activityId: "1", time: "2026-06-01T14:00:00Z", quantity: "1" })],
      [closeBefore],
    );
    const laterClosed = shortIntent(
      [fill({ id: "o3", activityId: "1", time: "2026-06-01T14:00:00Z" })],
      [closeAfter],
    );
    assert.deepEqual(openIntentsAt([tied], query, at).map((row) => row.id), [tied.id]);
    assert.deepEqual(openIntentsAt([already], query, at), []);
    assert.deepEqual(openIntentsAt([laterClosed], query, at).map((row) => row.id), [laterClosed.id]);
  });

  it("treats a Fill.compare tie on the first opening leg as open", () => {
    const tiedOpen = fill({
      id: "tied-open",
      activityId: "50",
      time: "2026-06-01T15:00:00Z",
    });
    const afterByActivity = fill({
      id: "after-activity",
      activityId: "51",
      time: "2026-06-01T15:00:00Z",
    });
    const intent = shortIntent([tiedOpen]);
    const later = shortIntent([afterByActivity]);
    assert.deepEqual(openIntentsAt([intent], query, at).map((row) => row.id), [intent.id]);
    assert.deepEqual(openIntentsAt([later], query, at), []);
  });

  it("treats a missing-fill parked close as the fill that closed the intent", () => {
    const openFill = fill({ id: "o", activityId: "1", time: "2026-06-01T14:00:00Z" });
    const parked = fill({
      id: "parked",
      activityId: "2",
      time: "2026-06-01T15:00:00Z",
      effect: PositionEffect.Closing,
      side: Side.Buy,
    });
    const held = shortIntent([openFill], [parked]).holdForMissingTape();
    assert.equal(held.state, "open");
    assert.equal(held.closingLegs.length, 0);
    assert.equal(held.pendingCloses[0]?.fill.id, parked.id);
    const before = fill({
      id: "before",
      activityId: "1",
      itemIndex: 1,
      time: "2026-06-01T14:30:00Z",
      effect: PositionEffect.Closing,
      side: Side.Buy,
    });
    const after = fill({
      id: "after",
      activityId: "3",
      time: "2026-06-01T16:00:00Z",
      effect: PositionEffect.Closing,
      side: Side.Buy,
    });
    const sameTimeLater = fill({
      id: "same-time-later",
      activityId: "3",
      time: "2026-06-01T15:00:00Z",
      effect: PositionEffect.Closing,
      side: Side.Buy,
    });
    assert.ok(Fill.compare(before, parked) < 0);
    assert.equal(Fill.compare(parked, parked), 0);
    assert.ok(Fill.compare(sameTimeLater, parked) > 0);
    assert.ok(Fill.compare(after, parked) > 0);
    assert.deepEqual(openIntentsAt([held], query, before).map((row) => row.id), [held.id]);
    assert.deepEqual(openIntentsAt([held], query, parked).map((row) => row.id), [held.id]);
    assert.deepEqual(openIntentsAt([held], query, sameTimeLater), []);
    assert.deepEqual(openIntentsAt([held], query, after), []);
  });

  it("keeps a hand-built intent whose closing fill ties with the query fill", () => {
    const openFill = fill({ id: "o", activityId: "1", time: "2026-06-01T14:00:00Z" });
    const closeTied = fill({
      id: "close-tie",
      activityId: "50",
      itemIndex: 0,
      time: "2026-06-01T15:00:00Z",
      effect: PositionEffect.Closing,
      side: Side.Buy,
    });
    const intent = shortIntent([openFill], [closeTied]);
    assert.equal(Fill.compare(closeTied, at), 0);
    assert.deepEqual(openIntentsAt([intent], query, at).map((row) => row.id), [intent.id]);
  });

  it("separates long from short, and one account from another", () => {
    const shortOpen = fill({ id: "s", activityId: "1", time: "2026-06-01T14:00:00Z" });
    const longOpen = fill({
      id: "l",
      activityId: "2",
      time: "2026-06-01T14:00:00Z",
      side: Side.Buy,
    });
    const otherAccount = fill({
      id: "a",
      activityId: "3",
      time: "2026-06-01T14:00:00Z",
      accountKey: OTHER,
    });
    const shorts = openIntentsAt(
      [shortIntent([shortOpen]), longIntent([longOpen]), shortIntent([otherAccount])],
      query,
      at,
    );
    assert.deepEqual(shorts.map((row) => row.id), [shortIntent([shortOpen]).id]);
    const longs = openIntentsAt(
      [shortIntent([shortOpen]), longIntent([longOpen])],
      { ...query, type: IntentType.LongOption },
      at,
    );
    assert.equal(longs.length, 1);
    assert.equal(longs[0]?.type, "long-option");
    const elsewhere = openIntentsAt(
      [shortIntent([otherAccount])],
      { ...query, accountKey: OTHER },
      at,
    );
    assert.equal(elsewhere.length, 1);
  });
});

describe("openLotsAt", () => {
  const sale = fill({
    id: "sale",
    activityId: "50",
    time: "2026-06-01T15:00:00Z",
    instrument: STOCK,
    side: Side.Sell,
    effect: PositionEffect.Closing,
    quantity: "100",
  });
  const stockQuery = { accountKey: ACCOUNT, instrumentKey: STOCK.key() };

  it("counts a buy at or before the sale and skips a later buy on the same intent", () => {
    const buy = fill({
      id: "buy",
      activityId: "1",
      time: "2026-06-01T14:00:00Z",
      instrument: STOCK,
      quantity: "100",
    });
    const later = fill({
      id: "later-buy",
      activityId: "9",
      time: "2026-06-02T14:00:00Z",
      instrument: STOCK,
      quantity: "50",
    });
    const intent = stockIntent([buy, later]);
    const lots = openLotsAt([intent], stockQuery, sale);
    assert.deepEqual(lots.map((row) => row.lot.fillId), ["buy"]);
    assert.equal(lots[0]?.intent.id, intent.id);
  });

  it("counts a lot on an intent a manual match closes after the sale", () => {
    const buy = fill({
      id: "buy",
      activityId: "1",
      time: "2026-06-01T14:00:00Z",
      instrument: STOCK,
      quantity: "100",
    });
    const closeAfter = fill({
      id: "close-after",
      activityId: "8",
      time: "2026-06-01T18:00:00Z",
      instrument: STOCK,
      side: Side.Sell,
      effect: PositionEffect.Closing,
      quantity: "100",
    });
    const intent = stockIntent([buy], [closeAfter]);
    assert.equal(intent.state, "closed");
    const lots = openLotsAt([intent], stockQuery, sale);
    assert.equal(lots.length, 1);
    assert.equal(lots[0]?.lot.fillId, "buy");
  });

  it("drops a lot whose intent was closed before the sale", () => {
    const buy = fill({
      id: "buy",
      activityId: "1",
      time: "2026-06-01T14:00:00Z",
      instrument: STOCK,
      quantity: "100",
    });
    const closeBefore = fill({
      id: "close-before",
      activityId: "2",
      time: "2026-06-01T14:30:00Z",
      instrument: STOCK,
      side: Side.Sell,
      effect: PositionEffect.Closing,
      quantity: "100",
    });
    const intent = stockIntent([buy], [closeBefore]);
    assert.deepEqual(openLotsAt([intent], stockQuery, sale), []);
  });

  it("counts a buy that ties with the sale on Fill.compare", () => {
    const tiedBuy = fill({
      id: "tied-buy",
      activityId: "50",
      itemIndex: 0,
      time: "2026-06-01T15:00:00Z",
      instrument: STOCK,
      quantity: "100",
    });
    const intent = stockIntent([tiedBuy]);
    assert.equal(Fill.compare(tiedBuy, sale), 0);
    assert.equal(openLotsAt([intent], stockQuery, sale).length, 1);
  });

  it("ignores an option intent and a lot in another account", () => {
    const option = shortIntent([
      fill({ id: "opt", activityId: "1", time: "2026-06-01T14:00:00Z" }),
    ]);
    const other = stockIntent([
      fill({
        id: "other-buy",
        activityId: "2",
        time: "2026-06-01T14:00:00Z",
        instrument: STOCK,
        quantity: "100",
        accountKey: OTHER,
      }),
    ]);
    assert.deepEqual(openLotsAt([option, other], stockQuery, sale), []);
    assert.equal(
      openLotsAt([other], { accountKey: OTHER, instrumentKey: STOCK.key() }, sale).length,
      1,
    );
  });
});
