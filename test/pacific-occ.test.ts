import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Contract } from "../src/contract.ts";
import { Decimal } from "../src/decimal.ts";
import { ManualMatchDeclaration, MissingFillAcceptanceDeclaration, RollDeclaration, SubdivisionDeclaration } from "../src/declaration.ts";
import { CalendarDate, Instant } from "../src/instant.ts";
import { pacificDateOf, pacificEndOfDayMs, pacificOffsetMs, pacificStartOfDayMs, ReportingWindow } from "../src/pacific-time.ts";
import { parseResolutions, serializeResolutions } from "../src/resolutions.ts";

const ms = (iso: string): number => Instant.parse(iso).epochNumber;

describe("Instant ISO round trip", () => {
  it("formats epoch ms as UTC ISO with milliseconds", () => {
    for (const iso of ["2026-12-14T20:00:00.000Z", "1999-12-31T23:59:59.999Z", "2024-02-29T00:00:00.001Z"]) {
      assert.equal(Instant.fromEpochMs(ms(iso)).toISOString(), iso);
    }
  });
});

describe("Pacific time", () => {
  it("dates instants near UTC midnight by the Pacific calendar", () => {
    assert.equal(pacificDateOf(ms("2026-12-14T07:59:59Z")).toString(), "2026-12-13");
    assert.equal(pacificDateOf(ms("2026-12-14T08:00:00Z")).toString(), "2026-12-14");
    assert.equal(pacificDateOf(ms("2026-07-01T06:59:59Z")).toString(), "2026-06-30");
    assert.equal(pacificDateOf(ms("2026-07-01T07:00:00Z")).toString(), "2026-07-01");
  });

  it("handles both DST transitions in 2026", () => {
    assert.equal(pacificOffsetMs(ms("2026-03-08T09:59:59Z")), -8 * 3_600_000);
    assert.equal(pacificOffsetMs(ms("2026-03-08T10:00:00Z")), -7 * 3_600_000);
    assert.equal(pacificOffsetMs(ms("2026-11-01T08:59:59Z")), -7 * 3_600_000);
    assert.equal(pacificOffsetMs(ms("2026-11-01T09:00:00Z")), -8 * 3_600_000);
    const spring = CalendarDate.parse("2026-03-08");
    assert.equal(Instant.fromEpochMs(pacificStartOfDayMs(spring)).toISOString(), "2026-03-08T08:00:00.000Z");
    assert.equal(Instant.fromEpochMs(pacificEndOfDayMs(spring)).toISOString(), "2026-03-09T06:59:59.000Z");
    const fall = CalendarDate.parse("2026-11-01");
    assert.equal(Instant.fromEpochMs(pacificStartOfDayMs(fall)).toISOString(), "2026-11-01T07:00:00.000Z");
    assert.equal(Instant.fromEpochMs(pacificEndOfDayMs(fall)).toISOString(), "2026-11-02T07:59:59.000Z");
  });

  it("reporting windows contain Pacific dates", () => {
    const month = ReportingWindow.month(CalendarDate.parse("2026-02-10"));
    assert.equal(month.last.toString(), "2026-02-28");
    assert.equal(month.label(), "2026-02");
    assert.ok(month.contains(CalendarDate.parse("2026-02-01")));
    assert.ok(!month.contains(CalendarDate.parse("2026-03-01")));
    assert.ok(ReportingWindow.day(CalendarDate.parse("2026-12-13")).containsInstant(Instant.parse("2026-12-14T07:30:00Z")));
  });
});

describe("OCC symbols on Contract", () => {
  it("parses and writes Schwab OCC option symbols", () => {
    const parsed = Contract.parseOcc("SPXW  261218P05800000");
    assert.equal(parsed?.root, "SPXW");
    assert.equal(parsed.expiration.toString(), "2026-12-18");
    assert.equal(parsed.right, "put");
    assert.equal(parsed.strike.toString(), "5800");
    assert.equal(Contract.parseOcc("SPY   270115C00612500")?.strike.toString(), "612.5");
    assert.equal(Contract.parseOcc("SPY 2701"), null);
    const contract = Contract.of({ underlying: "SPY", right: "call", expiration: CalendarDate.parse("2027-01-15"), strike: Decimal.parse("612.5"), multiplier: 100n });
    assert.equal(contract.occSymbol(), "SPY   270115C00612500");
    assert.equal(contract.quoteSymbol(), "SPY   270115C00612500");
  });

  it("prefers the tape symbol when it names the same contract (SPXW over SPX)", () => {
    const spx = Contract.of({ underlying: "SPX", right: "put", expiration: CalendarDate.parse("2026-12-18"), strike: Decimal.parse("5800"), multiplier: 100n, symbol: "SPXW  261218P05800000" });
    assert.equal(spx.quoteSymbol(), "SPXW  261218P05800000");
    const wrong = Contract.of({ underlying: "SPX", right: "put", expiration: CalendarDate.parse("2026-12-18"), strike: Decimal.parse("5800"), multiplier: 100n, symbol: "SPXW  261218P05900000" });
    assert.equal(wrong.quoteSymbol(), "SPX   261218P05800000");
  });
});

describe("resolutions store", () => {
  it("round-trips all four declaration kinds and drops unreadable entries", () => {
    const at = Instant.parse("2026-12-14T20:00:00Z");
    const list = [
      new SubdivisionDeclaration("1:0", [{ id: "a", quantity: Decimal.parse("1") }, { id: "b", quantity: Decimal.parse("2") }], at),
      new ManualMatchDeclaration([{ fillId: "1:0", partId: "a" }, { fillId: "2:0", partId: null }], { kind: "campaign", rollId: "r1" }, at),
      new RollDeclaration(["i1", "i2"], at),
      new MissingFillAcceptanceDeclaration("o1", "i1", at),
    ];
    const blob = serializeResolutions(list);
    const read = parseResolutions(blob);
    assert.equal(read.dropped, 0);
    assert.deepEqual(read.declarations.map((d) => d.id), list.map((d) => d.id));
    const doc = JSON.parse(blob) as { v: number; kind: string; declarations: unknown[] };
    doc.declarations.push({ kind: "roll" }, { kind: "nope", declaredAt: "2026-12-14T20:00:00Z" });
    assert.equal(parseResolutions(JSON.stringify(doc)).dropped, 2);
    assert.equal(parseResolutions("garbage").declarations.length, 0);
  });
});
