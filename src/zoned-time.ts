import { DomainError } from "./domain-error.ts";
import { CalendarDate } from "./instant.ts";

/**
 * Civil dates and wall times in a named time zone, through Intl (JavaScriptCore
 * has it; the Swift tests run the core under SES lockdown to prove it).
 * No Date object is used: the core does not read a clock.
 *
 * America/New_York is the exchange zone: the 16:15 ET settlement cutoff and
 * the regular-session close are Eastern wall times.
 */
export const EASTERN_ZONE = "America/New_York";

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let found = formatters.get(zone);
  if (!found) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(zone, found);
  }
  return found;
}

export interface ZonedParts {
  readonly date: CalendarDate;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

/**
 * formatToParts is slow in JavaScriptCore, and a derive asks for the same
 * instants many times (each fill, cutoff and window bound), so results are
 * kept per zone and instant. Bounded: cleared when it grows past the limit.
 */
const PARTS_LIMIT = 50_000;
const partsMemo = new Map<string, ZonedParts>();

export function zonedParts(zone: string, epochMs: number): ZonedParts {
  const key = zone + "@" + epochMs.toString();
  const known = partsMemo.get(key);
  if (known) return known;
  const computed = computeZonedParts(zone, epochMs);
  if (partsMemo.size >= PARTS_LIMIT) partsMemo.clear();
  partsMemo.set(key, computed);
  return computed;
}

function computeZonedParts(zone: string, epochMs: number): ZonedParts {
  const parts = formatterFor(zone).formatToParts(epochMs);
  const value = (type: string): string => {
    const found = parts.find((part) => part.type === type);
    if (!found) throw new DomainError(`${zone} time is missing ${type}`);
    return found.value;
  };
  return {
    date: CalendarDate.parse(`${value("year")}-${value("month")}-${value("day")}`),
    hour: Number(value("hour")) % 24,
    minute: Number(value("minute")),
    second: Number(value("second")),
  };
}

export function zonedOffsetMs(zone: string, epochMs: number): number {
  const local = zonedParts(zone, epochMs);
  const localAsUtc =
    local.date.utcMidnightMs() + local.hour * 3_600_000 + local.minute * 60_000 + local.second * 1_000;
  const wholeSeconds = epochMs - (((epochMs % 1_000) + 1_000) % 1_000);
  return localAsUtc - wholeSeconds;
}

export function zonedDateOf(zone: string, epochMs: number): CalendarDate {
  return zonedParts(zone, epochMs).date;
}

/** Epoch milliseconds of a wall time on `date` in `zone`. DST gaps resolve to the later offset. */
export function zonedWallTimeMs(zone: string, date: CalendarDate, hour: number, minute: number, second = 0): number {
  const wall = date.utcMidnightMs() + hour * 3_600_000 + minute * 60_000 + second * 1_000;
  const first = wall - zonedOffsetMs(zone, wall);
  return wall - zonedOffsetMs(zone, first);
}

export function easternDateOf(epochMs: number): CalendarDate {
  return zonedDateOf(EASTERN_ZONE, epochMs);
}

export function easternWallTimeMs(date: CalendarDate, hour: number, minute: number, second = 0): number {
  return zonedWallTimeMs(EASTERN_ZONE, date, hour, minute, second);
}

/**
 * NYSE early closes (13:00 ET). Maintained by hand; a missing entry makes the
 * desk wait for a 16:00 close that came at 13:00, so a half day shows the
 * session close as not-yet until 15:59 ET. It never presumes early.
 */
export const HALF_DAYS: readonly string[] = [
  "2025-07-03",
  "2025-11-28",
  "2025-12-24",
  "2026-11-27",
  "2026-12-24",
  "2027-11-26",
];

export function isHalfDay(date: CalendarDate): boolean {
  return HALF_DAYS.includes(date.toString());
}
