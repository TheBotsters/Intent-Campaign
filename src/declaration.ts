import { Decimal } from "./decimal.ts";
import { DomainError } from "./domain-error.ts";
import { Instant } from "./instant.ts";
import { type LegRef, legKey } from "./leg.ts";
import type { UnresolvedDeclarationReason } from "./reasons.ts";

export const DeclarationKind = {
  Subdivision: "subdivision",
  ManualMatch: "manual-match",
  Roll: "roll",
  MissingFillAcceptance: "missing-fill-acceptance",
} as const;

export type DeclarationKind = (typeof DeclarationKind)[keyof typeof DeclarationKind];

export type ManualMatchTarget =
  | { readonly kind: "closed-intent" }
  | { readonly kind: "open-intent" }
  | { readonly kind: "campaign"; readonly rollId: string };

export type Declaration =
  | SubdivisionDeclaration
  | ManualMatchDeclaration
  | RollDeclaration
  | MissingFillAcceptanceDeclaration;

export interface SubdivisionPartInput {
  readonly id: string;
  readonly quantity: Decimal;
}

/**
 * One fill split into parts whose quantities sum to the fill.
 * Zero or one subdivision per fill. Undo cascades to manual matches
 * that name its parts.
 */
export class SubdivisionDeclaration {
  readonly kind = DeclarationKind.Subdivision;
  readonly id: string;
  readonly declaredAt: Instant;
  readonly fillId: string;
  readonly parts: readonly SubdivisionPartInput[];

  constructor(fillId: string, parts: readonly SubdivisionPartInput[], declaredAt: Instant) {
    if (parts.length === 0) {
      throw new DomainError("a subdivision needs parts");
    }
    const ids = new Set<string>();
    for (const part of parts) {
      if (part.id.length === 0) {
        throw new DomainError("a subdivision part needs an id");
      }
      if (!part.quantity.isPositive()) {
        throw new DomainError(`subdivision part ${part.id} quantity must be positive`);
      }
      if (ids.has(part.id)) {
        throw new DomainError(`duplicate subdivision part ${part.id}`);
      }
      ids.add(part.id);
    }
    this.fillId = fillId;
    this.parts = parts;
    this.declaredAt = declaredAt;
    this.id = `decl:subdivision:${fillId}:${declaredAt.epochMs.toString()}`;
  }

  partQuantity(): Decimal {
    return this.parts.reduce((sum, part) => sum.add(part.quantity), Decimal.zero());
  }
}

/**
 * One stored match: named fills and/or parts go to a closed intent,
 * an open intent, or a campaign for a declared roll.
 * One object per match, never one slot per fill.
 */
export class ManualMatchDeclaration {
  readonly kind = DeclarationKind.ManualMatch;
  readonly id: string;
  readonly declaredAt: Instant;
  readonly legs: readonly LegRef[];
  readonly target: ManualMatchTarget;

  constructor(legs: readonly LegRef[], target: ManualMatchTarget, declaredAt: Instant) {
    if (legs.length === 0) {
      throw new DomainError("a manual match needs a leg");
    }
    const seen = new Set<string>();
    for (const leg of legs) {
      const key = legKey(leg.fillId, leg.partId);
      if (seen.has(key)) {
        throw new DomainError(`manual match names ${key} twice`);
      }
      seen.add(key);
    }
    this.legs = legs;
    this.target = target;
    this.declaredAt = declaredAt;
    const names = [...seen].sort().join("+");
    this.id = `decl:manual-match:${names}:${declaredAt.epochMs.toString()}`;
  }

  namesPartOf(fillId: string): boolean {
    return this.legs.some((leg) => leg.fillId === fillId && leg.partId !== null);
  }
}

/** Intents joined into a campaign. Campaigns exist only from a Roll. */
export class RollDeclaration {
  readonly kind = DeclarationKind.Roll;
  readonly id: string;
  readonly declaredAt: Instant;
  readonly intentIds: readonly string[];

  constructor(intentIds: readonly string[], declaredAt: Instant) {
    if (intentIds.length === 0) {
      throw new DomainError("a roll needs an intent");
    }
    const unique = [...new Set(intentIds)].sort();
    this.intentIds = unique;
    this.declaredAt = declaredAt;
    this.id = `decl:roll:${unique.join("+")}:${declaredAt.epochMs.toString()}`;
  }

  get campaignId(): string {
    return `campaign:${this.id}`;
  }
}

/** Clears a missing-fill flag. The intent proceeds with the fills on the tape. */
export class MissingFillAcceptanceDeclaration {
  readonly kind = DeclarationKind.MissingFillAcceptance;
  readonly id: string;
  readonly declaredAt: Instant;
  readonly orderId: string;
  readonly intentId: string;

  constructor(orderId: string, intentId: string, declaredAt: Instant) {
    this.orderId = orderId;
    this.intentId = intentId;
    this.declaredAt = declaredAt;
    this.id = `decl:missing-fill:${orderId}:${intentId}:${declaredAt.epochMs.toString()}`;
  }
}

export function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((id, index) => id === b[index]);
}

/**
 * A stored declaration that could not be applied. Derived, never stored.
 * Named legs (or the subdivision's fill) go back to auto-match or unmatched.
 */
export interface UnresolvedDeclaration {
  readonly declarationId: string;
  readonly kind: DeclarationKind;
  readonly legs: readonly LegRef[];
  readonly reason: UnresolvedDeclarationReason;
}
