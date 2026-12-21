import { DomainError } from "./domain-error.ts";

/**
 * Exact decimal as an integer at a fixed scale of 8.
 * Domain arithmetic never uses IEEE floats. A broker adapter is the only
 * place that accepts a JSON number, and it converts at the boundary.
 */
const SCALE = 8;
const FACTOR = 10n ** BigInt(SCALE);

export class Decimal {
  readonly minor: bigint;

  private constructor(minor: bigint) {
    this.minor = minor;
  }

  static readonly scale = SCALE;

  static zero(): Decimal {
    return new Decimal(0n);
  }

  static fromMinor(minor: bigint): Decimal {
    return new Decimal(minor);
  }

  static fromBigInt(value: bigint): Decimal {
    return new Decimal(value * FACTOR);
  }

  static parse(input: string): Decimal {
    const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(input.trim());
    if (!match) {
      throw new DomainError(`invalid decimal: ${input}`);
    }
    const sign = match[1] === "-" ? -1n : 1n;
    const whole = match[2];
    const fraction = match[3] ?? "";
    if (whole === undefined) {
      throw new DomainError(`invalid decimal: ${input}`);
    }
    if (fraction.length > SCALE) {
      throw new DomainError(
        `decimal has more than ${String(SCALE)} places: ${input}`,
      );
    }
    const frac = fraction.padEnd(SCALE, "0");
    const minor = sign * (BigInt(whole) * FACTOR + BigInt(frac));
    return new Decimal(minor);
  }

  /**
   * Broker-boundary conversion only. Broker JSON numbers are IEEE floats.
   * TODO(design): prefer a decimal string from the host when one is available.
   * `toFixed` rounds half away from zero at scale 8.
   */
  static fromJsonNumber(value: number): Decimal {
    if (!Number.isFinite(value)) {
      throw new DomainError("non-finite decimal");
    }
    return Decimal.parse(value.toFixed(SCALE));
  }

  add(other: Decimal): Decimal {
    return new Decimal(this.minor + other.minor);
  }

  sub(other: Decimal): Decimal {
    return new Decimal(this.minor - other.minor);
  }

  neg(): Decimal {
    return new Decimal(-this.minor);
  }

  abs(): Decimal {
    return new Decimal(this.minor < 0n ? -this.minor : this.minor);
  }

  mul(other: Decimal): Decimal {
    return new Decimal(divRoundHalfAway(this.minor * other.minor, FACTOR));
  }

  cmp(other: Decimal): -1 | 0 | 1 {
    if (this.minor < other.minor) return -1;
    if (this.minor > other.minor) return 1;
    return 0;
  }

  eq(other: Decimal): boolean {
    return this.minor === other.minor;
  }

  isZero(): boolean {
    return this.minor === 0n;
  }

  isNegative(): boolean {
    return this.minor < 0n;
  }

  isPositive(): boolean {
    return this.minor > 0n;
  }

  toString(): string {
    const negative = this.minor < 0n;
    const abs = negative ? -this.minor : this.minor;
    const whole = abs / FACTOR;
    const frac = (abs % FACTOR).toString().padStart(SCALE, "0").replace(/0+$/, "");
    const body = frac.length > 0 ? `${whole.toString()}.${frac}` : whole.toString();
    return negative ? `-${body}` : body;
  }
}

function divRoundHalfAway(numerator: bigint, denominator: bigint): bigint {
  const negative = (numerator < 0n) !== (denominator < 0n);
  const an = numerator < 0n ? -numerator : numerator;
  const ad = denominator < 0n ? -denominator : denominator;
  const quotient = an / ad;
  const remainder = an % ad;
  const rounded = remainder * 2n >= ad ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}
