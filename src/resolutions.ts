import { Decimal } from "./decimal.ts";
import {
  DeclarationKind,
  ManualMatchDeclaration,
  MissingFillAcceptanceDeclaration,
  RollDeclaration,
  SubdivisionDeclaration,
  type Declaration,
  type ManualMatchTarget,
} from "./declaration.ts";
import { Instant } from "./instant.ts";
import type { LegRef } from "./leg.ts";

/**
 * The stored declarations (subdivisions, manual matches, rolls, accepted
 * missing fills) as one JSON document, in the same store shape as a ledger.
 * Declarations name fills by id (activityId:index), never by account number.
 *
 * Parsing is total: an unreadable entry is dropped and counted, so a bad
 * row never blocks the rest of the book.
 */
export interface ResolutionsRead {
  readonly declarations: readonly Declaration[];
  readonly dropped: number;
}

export function emptyResolutions(): string {
  return JSON.stringify({ v: 1, kind: "resolutions", declarations: [] });
}

export function serializeResolutions(list: readonly Declaration[]): string {
  return JSON.stringify({ v: 1, kind: "resolutions", declarations: list.map(encodeDeclaration) });
}

export function parseResolutions(blob: string | null): ResolutionsRead {
  if (blob === null || blob.length === 0) return { declarations: [], dropped: 0 };
  let json: unknown;
  try {
    json = JSON.parse(blob);
  } catch {
    return { declarations: [], dropped: 1 };
  }
  if (typeof json !== "object" || json === null) return { declarations: [], dropped: 1 };
  const doc = json as { v?: unknown; kind?: unknown; declarations?: unknown };
  if (doc.v !== 1 || doc.kind !== "resolutions" || !Array.isArray(doc.declarations)) {
    return { declarations: [], dropped: 1 };
  }
  const declarations: Declaration[] = [];
  let dropped = 0;
  for (const raw of doc.declarations as unknown[]) {
    const decoded = decodeDeclaration(raw);
    if (decoded) declarations.push(decoded);
    else dropped += 1;
  }
  return { declarations, dropped };
}

function encodeDeclaration(declaration: Declaration): Record<string, unknown> {
  const declaredAt = declaration.declaredAt.toISOString();
  switch (declaration.kind) {
    case DeclarationKind.Subdivision:
      return {
        kind: declaration.kind,
        declaredAt,
        fillId: declaration.fillId,
        parts: declaration.parts.map((part) => ({ id: part.id, quantity: part.quantity.toString() })),
      };
    case DeclarationKind.ManualMatch:
      return {
        kind: declaration.kind,
        declaredAt,
        legs: declaration.legs.map((leg) => ({ fillId: leg.fillId, partId: leg.partId })),
        target: declaration.target,
      };
    case DeclarationKind.Roll:
      return { kind: declaration.kind, declaredAt, intentIds: declaration.intentIds };
    case DeclarationKind.MissingFillAcceptance:
      return {
        kind: declaration.kind,
        declaredAt,
        orderId: declaration.orderId,
        intentId: declaration.intentId,
      };
  }
}

function decodeDeclaration(raw: unknown): Declaration | null {
  if (typeof raw !== "object" || raw === null) return null;
  const row = raw as Record<string, unknown>;
  try {
    if (typeof row.declaredAt !== "string") return null;
    const declaredAt = Instant.parse(row.declaredAt);
    switch (row.kind) {
      case DeclarationKind.Subdivision: {
        if (typeof row.fillId !== "string" || !Array.isArray(row.parts)) return null;
        const parts = (row.parts as unknown[]).map((part) => {
          const p = part as { id?: unknown; quantity?: unknown };
          if (typeof p.id !== "string" || typeof p.quantity !== "string") throw new Error("part");
          return { id: p.id, quantity: Decimal.parse(p.quantity) };
        });
        return new SubdivisionDeclaration(row.fillId, parts, declaredAt);
      }
      case DeclarationKind.ManualMatch: {
        if (!Array.isArray(row.legs)) return null;
        const legs: LegRef[] = (row.legs as unknown[]).map((leg) => {
          const l = leg as { fillId?: unknown; partId?: unknown };
          if (typeof l.fillId !== "string") throw new Error("leg");
          return { fillId: l.fillId, partId: typeof l.partId === "string" ? l.partId : null };
        });
        const target = decodeTarget(row.target);
        if (!target) return null;
        return new ManualMatchDeclaration(legs, target, declaredAt);
      }
      case DeclarationKind.Roll: {
        if (!Array.isArray(row.intentIds)) return null;
        const ids = (row.intentIds as unknown[]).filter((id): id is string => typeof id === "string");
        return new RollDeclaration(ids, declaredAt);
      }
      case DeclarationKind.MissingFillAcceptance: {
        if (typeof row.orderId !== "string" || typeof row.intentId !== "string") return null;
        return new MissingFillAcceptanceDeclaration(row.orderId, row.intentId, declaredAt);
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function decodeTarget(raw: unknown): ManualMatchTarget | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as { kind?: unknown; rollId?: unknown };
  if (t.kind === "closed-intent") return { kind: "closed-intent" };
  if (t.kind === "open-intent") return { kind: "open-intent" };
  if (t.kind === "campaign" && typeof t.rollId === "string") return { kind: "campaign", rollId: t.rollId };
  return null;
}
