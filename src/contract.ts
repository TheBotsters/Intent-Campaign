import { Decimal } from "./decimal.ts";
import { DomainError } from "./domain-error.ts";
import { CalendarDate, Instant } from "./instant.ts";
import { easternWallTimeMs } from "./zoned-time.ts";

export type OptionRight = "put" | "call";

/**
 * How an option settles, for the settlement presumption.
 * equity-physical: stock or ETF options, delivered in shares.
 * index-pm: SPXW, cash-settled against the SPX regular-session close (decision 3, Dec 14 2026).
 * index-other: every other index root (SPX monthly, NDX, RUT, VIX ...). Never presumed.
 */
export type SettlementStyle = "equity-physical" | "index-pm" | "index-other";

/** Index option roots. Any underlying written with a leading "$" is an index too. */
const INDEX_ROOTS: ReadonlySet<string> = new Set([
  "SPX", "SPXW", "SPXQ", "XSP", "NDX", "NDXP", "XND", "RUT", "RUTW", "MRUT",
  "VIX", "VIXW", "DJX", "OEX", "XEO",
]);

/** Index roots presumed cash-settled against a session close, and the index whose close settles them. */
const PM_SETTLED: ReadonlyMap<string, string> = new Map([["SPXW", "$SPX"]]);

/** The settlement cutoff, 16:15 America/New_York on the expiration date. */
export const SETTLEMENT_CUTOFF_ET = { hour: 16, minute: 15 } as const;

export interface OccTerms {
  readonly symbol: string;
  readonly root: string;
  readonly expiration: CalendarDate;
  readonly right: OptionRight;
  readonly strike: Decimal;
}

/**
 * One option contract. Identity is underlying, right, expiration, strike,
 * and multiplier. The broker symbol is stored for display and is not part
 * of identity.
 */
export class Contract {
  readonly underlying: string;
  readonly right: OptionRight;
  readonly expiration: CalendarDate;
  readonly strike: Decimal;
  readonly multiplier: bigint;
  readonly symbol: string;
  /** key(), computed once: the matcher compares it for every fill against every intent. */
  private readonly keyText: string;

  private constructor(
    underlying: string,
    right: OptionRight,
    expiration: CalendarDate,
    strike: Decimal,
    multiplier: bigint,
    symbol: string,
  ) {
    this.underlying = underlying;
    this.right = right;
    this.expiration = expiration;
    this.strike = strike;
    this.multiplier = multiplier;
    this.symbol = symbol;
    this.keyText = `opt:${underlying}:${right}:${expiration.toString()}:${strike.toString()}:${multiplier.toString()}`;
  }

  static of(args: {
    underlying: string;
    right: OptionRight;
    expiration: CalendarDate;
    strike: Decimal;
    multiplier: bigint;
    symbol?: string;
  }): Contract {
    const underlying = args.underlying.trim().toUpperCase();
    if (underlying.length === 0) {
      throw new DomainError("option underlying is empty");
    }
    if (args.multiplier <= 0n) {
      throw new DomainError("option multiplier must be positive");
    }
    if (args.strike.isNegative()) {
      throw new DomainError("option strike is negative");
    }
    return new Contract(
      underlying,
      args.right,
      args.expiration,
      args.strike,
      args.multiplier,
      (args.symbol ?? "").trim(),
    );
  }

  key(): string {
    return this.keyText;
  }

  sameContract(other: Contract): boolean {
    return this.key() === other.key();
  }

  /**
   * The OCC option symbol Schwab quotes use: root padded to 6, YYMMDD, C or P,
   * strike × 1000 in 8 digits. Null when the root or strike cannot be written.
   */
  occSymbol(root: string = this.underlying): string | null {
    const cleaned = root.trim().toUpperCase();
    if (!/^[A-Z0-9.]{1,6}$/.test(cleaned)) return null;
    const thousandths = strikeThousandths(this.strike);
    if (thousandths === null) return null;
    const year = this.expiration.year % 100;
    const date = `${pad2(year)}${pad2(this.expiration.month)}${pad2(this.expiration.day)}`;
    const right = this.right === "call" ? "C" : "P";
    return `${cleaned.padEnd(6, " ")}${date}${right}${thousandths.toString().padStart(8, "0")}`;
  }

  /**
   * The symbol to ask Schwab for a quote. The tape's own symbol wins when it
   * parses as OCC and names this right, expiration, and strike (an SPXW
   * weekly has root SPXW and underlying $SPX). Otherwise built from the
   * underlying. Null when neither works.
   */
  quoteSymbol(): string | null {
    const parsed = Contract.parseOcc(this.symbol);
    if (
      parsed !== null &&
      parsed.right === this.right &&
      parsed.expiration.compare(this.expiration) === 0 &&
      parsed.strike.eq(this.strike)
    ) {
      return parsed.symbol;
    }
    return this.occSymbol();
  }

  /**
   * Parse an OCC symbol, with or without the root padding. Returns the
   * normalized 21-character symbol and its terms, or null.
   */
  static parseOcc(raw: string): OccTerms | null {
    const match = /^([A-Z0-9.]{1,6}?)\s*(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(raw.trim().toUpperCase());
    if (!match) return null;
    const [, root, yy, mm, dd, cp, strike] = match;
    if (!root || !yy || !mm || !dd || !cp || !strike) return null;
    let expiration: CalendarDate;
    try {
      expiration = CalendarDate.parse(`20${yy}-${mm}-${dd}`);
    } catch {
      return null;
    }
    const strikeDecimal = Decimal.fromMinor(BigInt(strike) * 100_000n);
    return {
      symbol: `${root.padEnd(6, " ")}${yy}${mm}${dd}${cp}${strike}`,
      root,
      expiration,
      right: cp === "C" ? "call" : "put",
      strike: strikeDecimal,
    };
  }

  /**
   * The OCC root, such as SPXW for an SPX weekly. Read from the broker symbol
   * when it parses as OCC and names this right, expiration, and strike;
   * otherwise the underlying without a leading "$".
   */
  get root(): string {
    const parsed = Contract.parseOcc(this.symbol);
    if (
      parsed !== null &&
      parsed.right === this.right &&
      parsed.expiration.compare(this.expiration) === 0 &&
      parsed.strike.eq(this.strike)
    ) {
      return parsed.root;
    }
    return this.underlying.replace(/^\$/, "");
  }

  settlement(): SettlementStyle {
    const root = this.root;
    if (PM_SETTLED.has(root)) return "index-pm";
    if (INDEX_ROOTS.has(root) || this.underlying.startsWith("$")) return "index-other";
    return "equity-physical";
  }

  /**
   * The symbol whose regular-session close decides the presumption: the
   * settling index for SPXW ($SPX), the underlying for equity options. Null
   * for index roots that are never presumed.
   */
  settlementSymbol(): string | null {
    switch (this.settlement()) {
      case "index-pm":
        return PM_SETTLED.get(this.root) ?? null;
      case "equity-physical":
        return this.underlying;
      default:
        return null;
    }
  }

  /** True at or after 16:15 America/New_York on the expiration date. */
  cutoffReached(asOf: Instant): boolean {
    const cutoff = easternWallTimeMs(this.expiration, SETTLEMENT_CUTOFF_ET.hour, SETTLEMENT_CUTOFF_ET.minute);
    return asOf.epochNumber >= cutoff;
  }

  /**
   * True when `asOf`'s UTC date is strictly after the expiration date.
   * TODO(design): this uses the UTC date of the passed instant and the
   * YYYY-MM-DD prefix of Schwab's expiration timestamp. It does not apply
   * an exchange close (for example 16:00 America/New_York).
   */
  isPastExpiration(asOf: Instant): boolean {
    return this.expiration.compare(asOf.utcDate()) < 0;
  }
}

function pad2(value: number): string {
  return value.toString().padStart(2, "0");
}

/** Strike in thousandths, or null when it has finer precision or is too large for 8 digits. */
function strikeThousandths(strike: Decimal): bigint | null {
  if (strike.isNegative()) return null;
  if (strike.minor % 100_000n !== 0n) return null;
  const value = strike.minor / 100_000n;
  if (value >= 100_000_000n) return null;
  return value;
}
