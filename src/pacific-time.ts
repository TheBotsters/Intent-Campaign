import { DomainError } from "./domain-error.ts";
import { CalendarDate, Instant } from "./instant.ts";

/**
 * America/Los_Angeles civil dates. Report windows and the tape's day
 * boundaries are Pacific, as in TradeBridge (pnl/time.js).
 *
 * This uses Intl.DateTimeFormat with a time zone. JavaScriptCore has it; the
 * Swift tests run this module under SES lockdown in JavaScriptCore to prove it.
 * No Date object is used: the core does not read a clock.
 */
export const PACIFIC_ZONE = "America/Los_Angeles";

let formatter: Intl.DateTimeFormat | null = null;

function pacificFormatter(): Intl.DateTimeFormat {
  formatter ??= new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC_ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  return formatter;
}

interface LocalParts {
  readonly date: CalendarDate;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

/** Kept per instant (formatToParts is slow in JavaScriptCore); bounded like zoned-time's. */
const PARTS_LIMIT = 50_000;
const partsMemo = new Map<number, LocalParts>();

function localParts(epochMs: number): LocalParts {
  const known = partsMemo.get(epochMs);
  if (known) return known;
  const computed = computeLocalParts(epochMs);
  if (partsMemo.size >= PARTS_LIMIT) partsMemo.clear();
  partsMemo.set(epochMs, computed);
  return computed;
}

function computeLocalParts(epochMs: number): LocalParts {
  const parts = pacificFormatter().formatToParts(epochMs);
  const value = (type: string): string => {
    const found = parts.find((part) => part.type === type);
    if (!found) throw new DomainError(`Pacific time is missing ${type}`);
    return found.value;
  };
  const hour = Number(value("hour")) % 24;
  return {
    date: CalendarDate.parse(`${value("year")}-${value("month")}-${value("day")}`),
    hour,
    minute: Number(value("minute")),
    second: Number(value("second")),
  };
}

/** Pacific offset from UTC at this instant, in milliseconds (for example -28800000 in winter). */
export function pacificOffsetMs(epochMs: number): number {
  const local = localParts(epochMs);
  const localAsUtc =
    local.date.utcMidnightMs() + local.hour * 3_600_000 + local.minute * 60_000 + local.second * 1_000;
  const wholeSeconds = epochMs - (((epochMs % 1_000) + 1_000) % 1_000);
  return localAsUtc - wholeSeconds;
}

/** The Pacific calendar date of an instant. */
export function pacificDateOf(epochMs: number): CalendarDate {
  return localParts(epochMs).date;
}

/** Epoch milliseconds of a Pacific wall time on `date`. DST gaps resolve to the later offset. */
export function pacificWallTimeMs(date: CalendarDate, hour: number, minute: number, second: number): number {
  const wall = date.utcMidnightMs() + hour * 3_600_000 + minute * 60_000 + second * 1_000;
  const first = wall - pacificOffsetMs(wall);
  const second2 = wall - pacificOffsetMs(first);
  return second2;
}

/** 00:00:00 Pacific on `date`. */
export function pacificStartOfDayMs(date: CalendarDate): number {
  return pacificWallTimeMs(date, 0, 0, 0);
}

/** 23:59:59 Pacific on `date`, the end bound TradeBridge sends Schwab. */
export function pacificEndOfDayMs(date: CalendarDate): number {
  return pacificWallTimeMs(date, 23, 59, 59);
}

export function isoOf(epochMs: number): string {
  return Instant.fromEpochMs(epochMs).toISOString();
}

export type ReportingWindowKind = "day" | "month";

/**
 * A Pacific day or month. Owns the rule for which window a close falls in:
 * the Pacific date of the closing fill.
 */
export class ReportingWindow {
  readonly kind: ReportingWindowKind;
  readonly first: CalendarDate;
  readonly last: CalendarDate;

  private constructor(kind: ReportingWindowKind, first: CalendarDate, last: CalendarDate) {
    this.kind = kind;
    this.first = first;
    this.last = last;
  }

  static day(date: CalendarDate): ReportingWindow {
    return new ReportingWindow("day", date, date);
  }

  static month(date: CalendarDate): ReportingWindow {
    return new ReportingWindow("month", date.firstOfMonth(), date.lastOfMonth());
  }

  static containing(kind: ReportingWindowKind, epochMs: number): ReportingWindow {
    const date = pacificDateOf(epochMs);
    return kind === "day" ? ReportingWindow.day(date) : ReportingWindow.month(date);
  }

  contains(date: CalendarDate): boolean {
    return date.compare(this.first) >= 0 && date.compare(this.last) <= 0;
  }

  /** True when the instant's Pacific date is inside the window. */
  containsInstant(instant: Instant): boolean {
    return this.contains(pacificDateOf(instant.epochNumber));
  }

  /** Every date in the window, in order. */
  days(): CalendarDate[] {
    const out: CalendarDate[] = [];
    for (let date = this.first; date.compare(this.last) <= 0; date = date.addDays(1)) out.push(date);
    return out;
  }

  previous(): ReportingWindow {
    return this.kind === "day" ? ReportingWindow.day(this.first.addDays(-1)) : ReportingWindow.month(this.first.addDays(-1));
  }

  next(): ReportingWindow {
    return this.kind === "day" ? ReportingWindow.day(this.last.addDays(1)) : ReportingWindow.month(this.last.addDays(1));
  }

  /** [start of the first day, start of the day after the last), Pacific, in epoch ms. */
  spanMs(): { readonly startMs: number; readonly endMs: number } {
    return { startMs: pacificStartOfDayMs(this.first), endMs: pacificStartOfDayMs(this.last.addDays(1)) };
  }

  label(): string {
    return this.kind === "day" ? this.first.toString() : this.first.toString().slice(0, 7);
  }
}
