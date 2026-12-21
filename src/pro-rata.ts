import { Decimal } from "./decimal.ts";
import { DomainError } from "./domain-error.ts";
import { Money } from "./money.ts";

/**
 * Splits `total` across `weights` so the parts sum exactly to `total`.
 * Each part is floor(total × weight / whole); leftover minor units go to
 * the last part. Used for subdivision fees. Not used for stock basis.
 */
export function splitProRata(total: Money, weights: readonly Decimal[]): Money[] {
  if (weights.length === 0) return [];
  const whole = weights.reduce((sum, weight) => sum.add(weight), Decimal.zero());
  if (!whole.isPositive()) {
    throw new DomainError("pro-rata whole must be positive");
  }
  if (total.amount.isNegative()) {
    throw new DomainError("pro-rata amount must not be negative");
  }
  const parts: Money[] = [];
  let allocated = 0n;
  for (let index = 0; index < weights.length; index += 1) {
    const weight = weights[index];
    if (!weight) throw new DomainError("pro-rata weight is missing");
    let minor: bigint;
    if (index === weights.length - 1) {
      minor = total.amount.minor - allocated;
    } else {
      minor = (total.amount.minor * weight.minor) / whole.minor;
      allocated += minor;
    }
    parts.push(new Money(Decimal.fromMinor(minor), total.currency));
  }
  return parts;
}
