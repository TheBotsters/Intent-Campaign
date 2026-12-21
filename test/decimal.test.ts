import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CalendarDate, Decimal, DomainError, Instant, Money } from "../src/index.ts";

describe("exact decimals and instants", () => {
  it("parses and adds without binary float error", () => {
    const sum = Decimal.parse("0.1").add(Decimal.parse("0.2"));
    assert.equal(sum.toString(), "0.3");
    assert.equal(Money.usd("1.50").extended(Decimal.parse("2"), 100n).toString(), "300 USD");
  });

  it("rejects more than 8 decimal places", () => {
    assert.throws(() => Decimal.parse("1.123456789"), DomainError);
  });

  it("converts Schwab JSON numbers at the boundary", () => {
    assert.equal(Decimal.fromJsonNumber(0.65).toString(), "0.65");
    assert.equal(Decimal.fromJsonNumber(211.06).toString(), "211.06");
    assert.equal(Decimal.fromJsonNumber(-0.65).abs().toString(), "0.65");
  });

  it("parses Schwab timestamps without reading a clock", () => {
    const instant = Instant.parse("2026-04-18T14:32:11+0000");
    assert.equal(instant.utcDate().toString(), "2026-04-18");
    const zoned = Instant.parse("2026-05-31T23:00:00-05:00");
    assert.equal(zoned.utcDate().toString(), "2026-06-01");
    assert.equal(CalendarDate.parsePrefix("2026-07-17T21:00:00.000+00:00").toString(), "2026-07-17");
    assert.equal(Instant.parse("1970-01-01T00:00:00Z").epochMs, 0n);
  });
});
