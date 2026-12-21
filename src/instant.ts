import { DomainError } from "./domain-error.ts";

/**
 * An instant the caller passed in. Constructed by parsing a timestamp string.
 * The domain never reads a clock.
 */
export class Instant {
  readonly epochMs: bigint;

  private constructor(epochMs: bigint) {
    this.epochMs = epochMs;
  }

  static parse(iso: string): Instant {
    const match =
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):?(\d{2}))$/.exec(
        iso.trim(),
      );
    if (!match) {
      throw new DomainError(`invalid instant: ${iso}`);
    }
    const year = numberPart(match[1], iso);
    const month = numberPart(match[2], iso);
    const day = numberPart(match[3], iso);
    const hour = numberPart(match[4], iso);
    const minute = numberPart(match[5], iso);
    const second = numberPart(match[6], iso);
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > daysInMonth(year, month) ||
      hour > 23 ||
      minute > 59 ||
      second > 60
    ) {
      throw new DomainError(`invalid instant: ${iso}`);
    }
    const fraction = match[7] ?? "";
    const millis = BigInt((fraction + "000").slice(0, 3));
    let offsetMinutes = 0;
    if (match[8] !== "Z") {
      const sign = match[9] === "-" ? -1 : 1;
      offsetMinutes = sign * (numberPart(match[10], iso) * 60 + numberPart(match[11], iso));
    }
    const days = daysFromCivil(year, month, day);
    const epochMs =
      days * 86_400_000n +
      BigInt(hour) * 3_600_000n +
      BigInt(minute) * 60_000n +
      BigInt(second) * 1_000n +
      millis -
      BigInt(offsetMinutes) * 60_000n;
    return new Instant(epochMs);
  }

  /** An instant from epoch milliseconds the host passed in. */
  static fromEpochMs(ms: number | bigint): Instant {
    if (typeof ms === "number") {
      if (!Number.isFinite(ms) || !Number.isInteger(ms)) {
        throw new DomainError("epoch milliseconds must be a finite integer");
      }
      return new Instant(BigInt(ms));
    }
    return new Instant(ms);
  }

  /** Epoch milliseconds as a JS number. Safe for any date this desk handles. */
  get epochNumber(): number {
    return Number(this.epochMs);
  }

  /** `YYYY-MM-DDTHH:mm:ss.SSSZ` in UTC, the shape Schwab accepts in a query. */
  toISOString(): string {
    const days = floorDiv(this.epochMs, 86_400_000n);
    const ofDay = Number(this.epochMs - days * 86_400_000n);
    const date = CalendarDate.fromCivilDays(days).toString();
    const hour = Math.floor(ofDay / 3_600_000);
    const minute = Math.floor((ofDay % 3_600_000) / 60_000);
    const second = Math.floor((ofDay % 60_000) / 1_000);
    const millis = ofDay % 1_000;
    return `${date}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}.${millis.toString().padStart(3, "0")}Z`;
  }

  compare(other: Instant): -1 | 0 | 1 {
    if (this.epochMs < other.epochMs) return -1;
    if (this.epochMs > other.epochMs) return 1;
    return 0;
  }

  /** UTC calendar date. Expiration comparisons use this, not a local zone. */
  utcDate(): CalendarDate {
    const days = floorDiv(this.epochMs, 86_400_000n);
    return CalendarDate.fromCivilDays(days);
  }
}

/** A calendar date with no time and no zone. */
export class CalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;

  private constructor(year: number, month: number, day: number) {
    this.year = year;
    this.month = month;
    this.day = day;
  }

  static parse(iso: string): CalendarDate {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
    if (!match) {
      throw new DomainError(`invalid date: ${iso}`);
    }
    const year = numberPart(match[1], iso);
    const month = numberPart(match[2], iso);
    const day = numberPart(match[3], iso);
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
      throw new DomainError(`invalid date: ${iso}`);
    }
    return new CalendarDate(year, month, day);
  }

  /** The `YYYY-MM-DD` prefix of a Schwab timestamp, with no zone conversion. */
  static parsePrefix(timestamp: string): CalendarDate {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(timestamp.trim());
    if (!match?.[1]) {
      throw new DomainError(`invalid date prefix: ${timestamp}`);
    }
    return CalendarDate.parse(match[1]);
  }

  static fromCivilDays(days: bigint): CalendarDate {
    const civil = civilFromDays(days);
    return new CalendarDate(civil.year, civil.month, civil.day);
  }

  /** Days since 1970-01-01. */
  civilDays(): bigint {
    return daysFromCivil(this.year, this.month, this.day);
  }

  /** Midnight UTC of this date, in epoch milliseconds. */
  utcMidnightMs(): number {
    return Number(this.civilDays() * 86_400_000n);
  }

  addDays(count: number): CalendarDate {
    if (!Number.isInteger(count)) throw new DomainError("day count must be an integer");
    return CalendarDate.fromCivilDays(this.civilDays() + BigInt(count));
  }

  /** Whole days from this date to `other`. Negative when `other` is earlier. */
  daysUntil(other: CalendarDate): number {
    return Number(other.civilDays() - this.civilDays());
  }

  firstOfMonth(): CalendarDate {
    return new CalendarDate(this.year, this.month, 1);
  }

  lastOfMonth(): CalendarDate {
    return new CalendarDate(this.year, this.month, daysInMonth(this.year, this.month));
  }

  compare(other: CalendarDate): -1 | 0 | 1 {
    if (this.year !== other.year) return this.year < other.year ? -1 : 1;
    if (this.month !== other.month) return this.month < other.month ? -1 : 1;
    if (this.day !== other.day) return this.day < other.day ? -1 : 1;
    return 0;
  }

  toString(): string {
    return `${pad4(this.year)}-${pad2(this.month)}-${pad2(this.day)}`;
  }
}

function numberPart(part: string | undefined, source: string): number {
  if (part === undefined) {
    throw new DomainError(`invalid instant: ${source}`);
  }
  return Number(part);
}

function pad2(value: number): string {
  return value.toString().padStart(2, "0");
}

function pad4(value: number): string {
  return value.toString().padStart(4, "0");
}

function isLeap(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  const lengths = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month === 2 && isLeap(year)) return 29;
  return lengths[month] ?? 0;
}

function floorDiv(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder !== 0n && numerator < 0n) return quotient - 1n;
  return quotient;
}

/** Howard Hinnant's days_from_civil, days since 1970-01-01. */
function daysFromCivil(year: number, month: number, day: number): bigint {
  let y = year;
  const m = month;
  if (m <= 2) y -= 1;
  const era = Math.floor((y >= 0 ? y : y - 399) / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return BigInt(era * 146097 + doe - 719468);
}

function civilFromDays(days: bigint): { year: number; month: number; day: number } {
  const z = Number(days + 719468n);
  const era = Math.floor((z >= 0 ? z : z - 146096) / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  return { year, month, day };
}
