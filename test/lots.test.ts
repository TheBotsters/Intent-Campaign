import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Decimal, Fill, FillOrigin, lotsInLifoOrder, maskAccount, Money, PositionEffect, Side, splitProRata, Stock, StockLot, Instant } from "../src/index.ts";


function stockFill(id: string, time: string, activityId: string, itemIndex: number): Fill {
  return Fill.fromFacts({
    id,
    activityId,
    itemIndex,
    instrument: Stock.of("AMZN"),
    side: Side.Buy,
    effect: PositionEffect.Opening,
    quantity: Decimal.parse("10"),
    price: Money.usd("100"),
    fees: Money.usd("0"),
    time: Instant.parse(time),
    orderId: null,
    origin: FillOrigin.Trade,
    description: "synthetic",
    accountKey: "000000049001",
  });
}

describe("LIFO ordering helper", () => {
  it("orders lots latest-tape-first", () => {
    const early = new StockLot(stockFill("1:0", "2026-06-01T14:00:00Z", "1", 0), Decimal.parse("10"), Money.usd("100"));
    const mid = new StockLot(stockFill("2:0", "2026-06-01T15:00:00Z", "2", 0), Decimal.parse("5"), Money.usd("110"));
    const late = new StockLot(stockFill("3:0", "2026-06-01T16:00:00Z", "3", 0), Decimal.parse("7"), Money.usd("120"));
    const ordered = lotsInLifoOrder([early, late, mid]);
    assert.deepEqual(
      ordered.map((lot) => lot.fillId),
      ["3:0", "2:0", "1:0"],
    );
  });

  it("breaks a time tie with later tape order first", () => {
    const first = new StockLot(stockFill("9:0", "2026-06-01T14:00:00Z", "9", 0), Decimal.parse("1"), Money.usd("1"));
    const second = new StockLot(stockFill("10:0", "2026-06-01T14:00:00Z", "10", 0), Decimal.parse("1"), Money.usd("2"));
    const ordered = lotsInLifoOrder([first, second]);
    assert.deepEqual(
      ordered.map((lot) => lot.fillId),
      ["10:0", "9:0"],
    );
  });
});

describe("account mask", () => {
  it("shows the last four, and fully masks four or fewer", () => {
    assert.equal(maskAccount("000000049001"), "••••9001");
    assert.equal(maskAccount("1234"), "••••");
    assert.equal(maskAccount("99"), "••");
    assert.equal(maskAccount(""), "•");
  });
});

describe("subdivision fee split", () => {
  it("assigns leftover minor units to the last part so the parts sum to the fill", () => {
    const parts = splitProRata(Money.usd("0.01"), [Decimal.parse("1"), Decimal.parse("1"), Decimal.parse("1")]);
    const sum = parts.reduce((total, fee) => total.add(fee), Money.usd("0"));
    assert.equal(sum.toString(), "0.01 USD");
    assert.equal(parts.length, 3);
  });
});