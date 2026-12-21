import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AssignedLeg,
  CalendarDate,
  Contract,
  Decimal,
  Fill,
  FillOrigin,
  Instant,
  Intent,
  IntentType,
  Money,
  Order,
  PositionEffect,
  Side,
  missingFillFlags,
  reportedFillShortfall,
} from "../src/index.ts";

const ACCOUNT = "000000049001";
const WHEN = "2026-06-01T14:00:00Z";
const LATER = "2026-06-01T15:00:00Z";

const call = Contract.of({
  underlying: "NVDA",
  right: "call",
  expiration: CalendarDate.parsePrefix("2026-07-17"),
  strike: Decimal.parse("100"),
  multiplier: 100n,
});

function optionFill(args: {
  id: string;
  orderId: string | null;
  quantity: string;
  time?: string;
}): Fill {
  return Fill.fromFacts({
    id: args.id,
    activityId: args.id,
    itemIndex: 0,
    instrument: call,
    side: Side.Sell,
    effect: PositionEffect.Opening,
    quantity: Decimal.parse(args.quantity),
    price: Money.usd("1"),
    fees: Money.usd("0"),
    time: Instant.parse(args.time ?? WHEN),
    orderId: args.orderId,
    origin: FillOrigin.Trade,
    description: "synthetic",
    accountKey: ACCOUNT,
  });
}

function intentFrom(fill: Fill): Intent {
  return Intent.open({
    id: `intent:${fill.id}`,
    type: IntentType.ShortOption,
    instrument: fill.instrument,
    accountKey: fill.accountKey,
    opens: [AssignedLeg.whole(fill)],
  });
}

describe("reportedFillShortfall", () => {
  const tape = [optionFill({ id: "a", orderId: "ord", quantity: "3" })];

  it("is the amount by which the report exceeds the tape", () => {
    const short = reportedFillShortfall(new Order("ord", "FILLED", Decimal.parse("5"), null), tape);
    assert.equal(short?.toString(), "2");
  });

  it("is null when the tape equals the report", () => {
    assert.equal(
      reportedFillShortfall(new Order("ord", "FILLED", Decimal.parse("3"), null), tape),
      null,
    );
  });

  it("is null when the tape exceeds the report", () => {
    assert.equal(
      reportedFillShortfall(new Order("ord", "FILLED", Decimal.parse("1"), null), tape),
      null,
    );
  });

  it("is null when the broker reported no quantity", () => {
    assert.equal(reportedFillShortfall(new Order("ord", "FILLED", null, null), tape), null);
  });
});

describe("missingFillFlags", () => {
  it("flags the intent that contains a short order", () => {
    const fill = optionFill({ id: "a", orderId: "ord", quantity: "1" });
    const intent = intentFrom(fill);
    const flags = missingFillFlags(
      [new Order("ord", "FILLED", Decimal.parse("2"), null)],
      [fill],
      [intent],
    );
    assert.deepEqual(flags, [{ orderId: "ord", intentId: intent.id }]);
  });

  it("does not flag an equal report, a tape that exceeds the report, or a missing report", () => {
    const fill = optionFill({ id: "a", orderId: "ord", quantity: "2" });
    const intent = intentFrom(fill);
    for (const reported of [Decimal.parse("2"), Decimal.parse("1"), null]) {
      const flags = missingFillFlags(
        [new Order("ord", "FILLED", reported, null)],
        [fill],
        [intent],
      );
      assert.deepEqual(flags, []);
    }
  });

  it("flags each intent that holds fills of one short order", () => {
    const first = optionFill({ id: "a", orderId: "ord", quantity: "1" });
    const second = optionFill({ id: "b", orderId: "ord", quantity: "1", time: LATER });
    const left = intentFrom(first);
    const right = intentFrom(second);
    const flags = missingFillFlags(
      [new Order("ord", "FILLED", Decimal.parse("4"), null)],
      [first, second],
      [left, right],
    );
    assert.deepEqual(flags, [
      { orderId: "ord", intentId: left.id },
      { orderId: "ord", intentId: right.id },
    ]);
  });

  it("does not flag an unrelated cycle on the same contract", () => {
    const shortFill = optionFill({ id: "a", orderId: "short", quantity: "1" });
    const other = optionFill({ id: "b", orderId: "other", quantity: "1", time: LATER });
    const flagged = intentFrom(shortFill);
    const unrelated = intentFrom(other);
    const flags = missingFillFlags(
      [
        new Order("short", "FILLED", Decimal.parse("3"), null),
        new Order("other", "FILLED", Decimal.parse("1"), null),
      ],
      [shortFill, other],
      [flagged, unrelated],
    );
    assert.deepEqual(flags, [{ orderId: "short", intentId: flagged.id }]);
  });

  it("does not flag an order whose fills are all unmatched", () => {
    const fill = optionFill({ id: "a", orderId: "ord", quantity: "1" });
    const bystander = optionFill({ id: "b", orderId: "else", quantity: "1", time: LATER });
    const flags = missingFillFlags(
      [new Order("ord", "FILLED", Decimal.parse("4"), null)],
      [fill, bystander],
      [intentFrom(bystander)],
    );
    assert.deepEqual(flags, []);
  });

  it("clears only the accepted order and intent pair", () => {
    const first = optionFill({ id: "a", orderId: "ord", quantity: "1" });
    const second = optionFill({ id: "b", orderId: "ord", quantity: "1", time: LATER });
    const left = intentFrom(first);
    const right = intentFrom(second);
    const flags = missingFillFlags(
      [new Order("ord", "FILLED", Decimal.parse("4"), null)],
      [first, second],
      [left, right],
      [{ orderId: "ord", intentId: left.id }],
    );
    assert.deepEqual(flags, [{ orderId: "ord", intentId: right.id }]);
  });
});
