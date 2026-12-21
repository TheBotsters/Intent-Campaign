import {
  CalendarDate,
  Contract,
  Decimal,
  Fill,
  FillOrigin,
  Instant,
  Money,
  PositionEffect,
  Side,
  Stock,
  type Instrument,
  type PositionEffect as PositionEffectName,
} from "../src/index.ts";

/** Synthetic fills. Made-up account keys. No live data. */

export const ACCOUNT = "000000049001";
export const ACCOUNT_B = "000000049002";

export interface OptionTerms {
  readonly underlying: string;
  readonly right: "CALL" | "PUT";
  readonly expiration: string;
  readonly strike: number;
  readonly multiplier?: number;
  readonly symbol?: string;
}

export function optionInstrument(terms: OptionTerms): Contract {
  const expiration = terms.expiration.includes("T")
    ? terms.expiration
    : `${terms.expiration}T21:00:00.000+00:00`;
  return Contract.of({
    underlying: terms.underlying,
    right: terms.right === "CALL" ? "call" : "put",
    expiration: CalendarDate.parsePrefix(expiration),
    strike: Decimal.fromJsonNumber(terms.strike),
    multiplier: BigInt(terms.multiplier ?? 100),
    symbol: terms.symbol ?? `${terms.underlying} synthetic ${terms.right} ${terms.strike.toString()}`,
  });
}

export function equityInstrument(symbol: string): Stock {
  return Stock.of(symbol);
}

export interface LegSpec {
  readonly instrument: Instrument;
  readonly amount: number;
  readonly price: number;
  readonly positionEffect?: "OPENING" | "CLOSING" | "AUTOMATIC" | "UNKNOWN";
}

export interface TradeSpec {
  readonly activityId: number;
  readonly time: string;
  readonly orderId?: number;
  readonly description?: string;
  readonly legs: readonly LegSpec[];
  readonly fees?: readonly { readonly feeType: string; readonly cost: number }[];
  readonly status?: string;
  readonly type?: string;
  readonly activityType?: string;
  readonly accountNumber?: string;
}

/** One synthetic trade, already turned into broker-neutral fills. */
export interface TradeBatch {
  readonly fills: readonly Fill[];
  readonly activityId: number;
  readonly time: string;
  readonly accountNumber: string;
  readonly spec: TradeSpec;
}

export function transaction(spec: TradeSpec): TradeBatch {
  return {
    fills: fillsFromSpec(spec),
    activityId: spec.activityId,
    time: spec.time,
    accountNumber: spec.accountNumber ?? ACCOUNT,
    spec,
  };
}

function isFillList(row: Fill | TradeBatch | readonly Fill[]): row is readonly Fill[] {
  return Array.isArray(row);
}

export function flattenFills(rows: readonly (Fill | TradeBatch | readonly Fill[])[]): Fill[] {
  const out: Fill[] = [];
  for (const row of rows) {
    if (row instanceof Fill) out.push(row);
    else if (isFillList(row)) out.push(...row);
    else out.push(...row.fills);
  }
  return out;
}

function fillsFromSpec(spec: TradeSpec): Fill[] {
  const origin = originOf(spec);
  const time = Instant.parse(spec.time);
  const accountKey = (spec.accountNumber ?? ACCOUNT).trim();
  const orderId = spec.orderId === undefined ? null : String(spec.orderId);
  const description = spec.description ?? "synthetic trade";
  let feeMinor = 0n;
  for (const fee of spec.fees ?? []) {
    feeMinor += Decimal.fromJsonNumber(fee.cost).abs().minor;
  }
  const fees = allocate(Decimal.fromMinor(feeMinor), spec.legs.length);
  return spec.legs.map((leg, index) => {
    const fee = fees[index];
    if (!fee) throw new Error("fee allocation missed a leg");
    return Fill.fromFacts({
      id: `${String(spec.activityId)}:${String(index)}`,
      activityId: String(spec.activityId),
      itemIndex: index,
      instrument: leg.instrument,
      side: leg.amount > 0 ? Side.Buy : Side.Sell,
      effect: effectOf(leg.positionEffect),
      quantity: Decimal.fromJsonNumber(Math.abs(leg.amount)),
      price: new Money(Decimal.fromJsonNumber(leg.price), "USD"),
      fees: new Money(fee, "USD"),
      time,
      orderId,
      origin,
      description,
      accountKey,
    });
  });
}

function originOf(spec: TradeSpec): FillOrigin {
  const type = spec.type ?? "TRADE";
  if (type === "TRADE") return FillOrigin.Trade;
  if (type === "RECEIVE_AND_DELIVER") return classifyDelivery(spec.description ?? "");
  return FillOrigin.UnclassifiedDelivery;
}

function classifyDelivery(description: string): FillOrigin {
  const text = description.toLowerCase();
  const assignment = /\b(assign(?:ed|ment)?|exercised?)\b/.test(text);
  const expiration = /\b(expir\w*|worthless)\b/.test(text);
  if (assignment && expiration) return FillOrigin.UnclassifiedDelivery;
  if (assignment) return FillOrigin.Assignment;
  if (expiration) return FillOrigin.Expiration;
  return FillOrigin.UnclassifiedDelivery;
}

function effectOf(value: LegSpec["positionEffect"]): PositionEffectName {
  switch (value) {
    case "OPENING":
      return PositionEffect.Opening;
    case "CLOSING":
      return PositionEffect.Closing;
    case "AUTOMATIC":
      return PositionEffect.Automatic;
    case "UNKNOWN":
      return PositionEffect.Unknown;
    default:
      return PositionEffect.Opening;
  }
}

function allocate(total: Decimal, count: number): Decimal[] {
  if (count <= 0) return [];
  const base = total.minor / BigInt(count);
  let remainder = total.minor % BigInt(count);
  const parts: Decimal[] = [];
  for (let index = 0; index < count; index += 1) {
    const extra = remainder > 0n ? 1n : 0n;
    if (remainder > 0n) remainder -= 1n;
    parts.push(Decimal.fromMinor(base + extra));
  }
  return parts;
}

export const NVDA_JUL_CALL_100: OptionTerms = {
  underlying: "NVDA",
  right: "CALL",
  expiration: "2026-07-17",
  strike: 100,
};

export const NVDA_JUL_CALL_110: OptionTerms = {
  underlying: "NVDA",
  right: "CALL",
  expiration: "2026-07-17",
  strike: 110,
};

export const NVDA_JUL_PUT_100: OptionTerms = {
  underlying: "NVDA",
  right: "PUT",
  expiration: "2026-07-17",
  strike: 100,
};

export const AS_OF = "2026-06-01T15:00:00Z";
export const DECLARED_AT = "2026-06-01T16:00:00Z";
