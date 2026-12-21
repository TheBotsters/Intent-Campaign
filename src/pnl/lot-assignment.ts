import { DeclarationKind, type Declaration, type ManualMatchDeclaration, type SubdivisionDeclaration } from "../declaration.ts";
import { Decimal } from "../decimal.ts";
import { DomainError } from "../domain-error.ts";
import { Fill } from "../fill.ts";
import { IntentType } from "../intent-type.ts";
import { legKey, type LegRef } from "../leg.ts";
import type { Money } from "../money.ts";
import { openIntentsAt } from "../open-at.ts";
import type { BookSnapshot, PositionBook } from "../position-book.ts";
import { Stock } from "../stock.ts";
import { UnmatchedReason, type UnmatchedLeg } from "../unmatched.ts";

/** One open stock lot a sale could close: an opening leg of an open long-stock intent. */
export interface LotCandidate {
  readonly fill: Fill;
  readonly partId: string | null;
  readonly shares: Decimal;
  readonly price: Money;
  readonly intentId: string;
}

export interface AssignLotsAction {
  readonly action: "assign-lots";
  readonly saleFillId: string;
  readonly salePartId: string | null;
  readonly lots: readonly { readonly fillId: string; readonly partId: string | null; readonly shares: string }[];
}

export interface UndoLotAssignmentAction {
  readonly action: "undo-lot-assignment";
  readonly declarationId: string;
}

export type LotAction = AssignLotsAction | UndoLotAssignmentAction;

/** Part ids a lot split uses: the shares assigned, and the rest that stays open. */
export const LOT_PART = "lot";
export const REST_PART = "rest";

/**
 * Open lots for the sale's account and stock at the sale's time, newest
 * first (LIFO from the transaction tape). Nothing is chosen.
 */
export function lotCandidates(snapshot: BookSnapshot, sale: UnmatchedLeg): LotCandidate[] {
  if (!(sale.instrument instanceof Stock)) return [];
  const open = openIntentsAt(
    snapshot.intents,
    { accountKey: sale.accountKey, instrumentKey: sale.instrument.key(), type: IntentType.LongStock },
    sale.fill,
  );
  const out: LotCandidate[] = [];
  for (const intent of open) {
    if (intent.state !== "open") continue;
    for (const leg of intent.openingLegs) {
      if (Fill.compare(leg.fill, sale.fill) > 0) continue;
      out.push({ fill: leg.fill, partId: leg.partId, shares: leg.quantity, price: leg.price, intentId: intent.id });
    }
  }
  return out.sort((a, b) => Fill.compare(b.fill, a.fill) || (a.partId ?? "").localeCompare(b.partId ?? ""));
}

/** Leg keys named by a stored closed-intent match: these lots (or parts) are taken. */
export function closedMatchLegKeys(declarations: readonly Declaration[]): Set<string> {
  const keys = new Set<string>();
  for (const d of declarations) {
    if (d.kind === DeclarationKind.ManualMatch && d.target.kind === "closed-intent") {
      for (const leg of d.legs) keys.add(legKey(leg.fillId, leg.partId));
    }
  }
  return keys;
}

/** Leg keys named by any stored manual match. */
function namedLegKeys(declarations: readonly Declaration[]): Set<string> {
  const keys = new Set<string>();
  for (const d of declarations) {
    if (d.kind === DeclarationKind.ManualMatch) for (const leg of d.legs) keys.add(legKey(leg.fillId, leg.partId));
  }
  return keys;
}

/** A stored manual match that closes a stock sale: a lot assignment. */
export function isLotAssignment(d: Declaration, fillById: ReadonlyMap<string, Fill>): d is ManualMatchDeclaration {
  if (d.kind !== DeclarationKind.ManualMatch || d.target.kind !== "closed-intent") return false;
  return d.legs.some((leg) => {
    const fill = fillById.get(leg.fillId);
    return fill !== undefined && fill.instrument instanceof Stock && fill.side === "sell";
  });
}

/**
 * Apply a lot action to the book as ordinary declarations, each checked at
 * entry. Returns a message for the window. Throws DomainError on a rejection;
 * the caller discards the book, so a rejected action changes nothing.
 *
 * How a split lot is kept (failure-mode table: lot assignment):
 * - Assigning part of a lot subdivides its fill: the first split gives parts
 *   "lot" (assigned) and "rest"; splitting an open part again carves a new
 *   piece "lot-N" off it, any number of times.
 * - Every part not named by a closed-intent match is held open by its own
 *   one-leg open-intent match, so it stays a lot later sales can use.
 * - A part is taken (claimed) only when a closed-intent match names it.
 * - Undo removes the assignment; parts it used go back to being held open,
 *   and a fill none of whose parts is taken is made whole again.
 */
export function applyLotAction(book: PositionBook, snapshot: BookSnapshot, action: LotAction, declaredAt: string): string {
  if (action.action === "undo-lot-assignment") return undoLotAssignment(book, action.declarationId, declaredAt);
  return assignLots(book, snapshot, action, declaredAt);
}

function assignLots(book: PositionBook, snapshot: BookSnapshot, action: AssignLotsAction, declaredAt: string): string {
  const sale = snapshot.unmatched.find(
    (row) => row.fillId === action.saleFillId && row.partId === action.salePartId,
  );
  if (!sale || sale.reason !== UnmatchedReason.MultiLotStockSale) {
    throw new DomainError("That sale is no longer on the unmatched list as a multi-lot stock sale.");
  }
  if (action.lots.length === 0) throw new DomainError("Choose at least one lot.");
  const candidates = lotCandidates(snapshot, sale);
  const chosen = new Set<string>();
  let total = Decimal.zero();
  const plan: { candidate: LotCandidate; shares: Decimal }[] = [];
  for (const lot of action.lots) {
    const key = legKey(lot.fillId, lot.partId);
    if (chosen.has(key)) throw new DomainError("A lot is named twice.");
    chosen.add(key);
    const candidate = candidates.find((c) => c.fill.id === lot.fillId && c.partId === lot.partId);
    if (!candidate) throw new DomainError("A chosen lot is not open at the time of the sale.");
    let shares: Decimal;
    try {
      shares = Decimal.parse(lot.shares);
    } catch {
      throw new DomainError("Share counts must be numbers.");
    }
    if (!shares.isPositive()) throw new DomainError("Share counts must be above zero.");
    if (shares.cmp(candidate.shares) > 0) {
      throw new DomainError(`A lot has ${candidate.shares.toString()} shares; ${shares.toString()} were assigned to it.`);
    }
    total = total.add(shares);
    plan.push({ candidate, shares });
  }
  if (!total.eq(sale.quantity)) {
    throw new DomainError(`The shares assigned (${total.toString()}) must equal the sale (${sale.quantity.toString()}).`);
  }

  const legs: LegRef[] = [{ fillId: sale.fillId, partId: sale.partId }];
  // Partial picks first: each carves a piece off its lot (the rest stays held open).
  for (const { candidate, shares } of plan) {
    if (shares.eq(candidate.shares)) continue;
    legs.push({ fillId: candidate.fill.id, partId: splitOff(book, candidate, shares, declaredAt) });
  }
  // Whole picks: an open part gives up its holder so the closed match can name it.
  for (const { candidate, shares } of plan) {
    if (!shares.eq(candidate.shares)) continue;
    if (candidate.partId !== null) {
      const holder = holderOf(book.storedDeclarations(), candidate.fill.id, candidate.partId);
      if (holder) book.undo(holder.id);
    }
    legs.push({ fillId: candidate.fill.id, partId: candidate.partId });
  }
  book.manualMatch({ legs, target: { kind: "closed-intent" }, declaredAt });
  return `Assigned ${sale.quantity.toString()} shares to ${plan.length.toString()} lot(s).`;
}

/** Carve shares off a lot (a whole fill or an open part). Returns the new piece's part id. */
function splitOff(book: PositionBook, candidate: LotCandidate, shares: Decimal, declaredAt: string): string {
  const fillId = candidate.fill.id;
  const sub = subdivisionOf(book.storedDeclarations(), fillId);
  let parts: { id: string; quantity: Decimal }[];
  let pieceId: string;
  if (candidate.partId === null) {
    if (sub) throw new DomainError("That lot is already split; choose one of its parts.");
    pieceId = LOT_PART;
    parts = [
      { id: LOT_PART, quantity: shares },
      { id: REST_PART, quantity: candidate.shares.sub(shares) },
    ];
  } else {
    if (!sub) throw new DomainError("That part of a lot is not stored any more.");
    pieceId = nextPieceId(sub.parts.map((p) => p.id));
    parts = sub.parts.map((p) => ({ id: p.id, quantity: p.id === candidate.partId ? p.quantity.sub(shares) : p.quantity }));
    parts.push({ id: pieceId, quantity: shares });
  }
  rewriteFill(book, fillId, parts, pieceId, declaredAt);
  return pieceId;
}

/**
 * Replace a fill's subdivision with new parts. Matches that named its parts
 * (other than the open holders) are re-declared as they were; every part
 * not named afterwards, except the reserved one, gets an open holder.
 */
function rewriteFill(book: PositionBook, fillId: string, parts: readonly { id: string; quantity: Decimal }[], reserved: string, declaredAt: string): void {
  const stored = book.storedDeclarations();
  const sub = subdivisionOf(stored, fillId);
  const keep = stored
    .filter((d): d is ManualMatchDeclaration => d.kind === DeclarationKind.ManualMatch && d.legs.some((l) => l.fillId === fillId && l.partId !== null) && !isHolder(d))
    .sort((a, b) => a.declaredAt.compare(b.declaredAt));
  if (sub) book.undo(sub.id);
  book.subdivide({ fillId, parts: parts.map((p) => ({ id: p.id, quantity: p.quantity.toString() })), declaredAt });
  for (const d of keep) book.manualMatch({ legs: d.legs, target: d.target, declaredAt: d.declaredAt.toISOString() });
  holdUnnamedParts(book, fillId, reserved, declaredAt);
}

function holdUnnamedParts(book: PositionBook, fillId: string, reserved: string | null, declaredAt: string): void {
  const stored = book.storedDeclarations();
  const sub = subdivisionOf(stored, fillId);
  if (!sub) return;
  const named = namedLegKeys(stored);
  for (const part of sub.parts) {
    if (part.id === reserved || named.has(legKey(fillId, part.id))) continue;
    book.manualMatch({ legs: [{ fillId, partId: part.id }], target: { kind: "open-intent" }, declaredAt });
  }
}

function undoLotAssignment(book: PositionBook, declarationId: string, declaredAt: string): string {
  const match = book.storedDeclarations().find((d) => d.id === declarationId);
  if (!match || match.kind !== DeclarationKind.ManualMatch || match.target.kind !== "closed-intent") {
    throw new DomainError("That lot assignment is not stored any more.");
  }
  book.undo(match.id);
  const splitFills = [...new Set(match.legs.filter((leg) => leg.partId !== null).map((leg) => leg.fillId))];
  for (const fillId of splitFills) {
    const stored = book.storedDeclarations();
    const sub = subdivisionOf(stored, fillId);
    if (!sub) continue;
    const taken = closedMatchLegKeys(stored);
    if (sub.parts.some((p) => taken.has(legKey(fillId, p.id)))) {
      // Other assignments still use parts of this lot: the freed part goes back to being held open.
      holdUnnamedParts(book, fillId, null, declaredAt);
    } else {
      // Nothing uses the lot any more: make it whole (the open holders go with the split).
      book.undo(sub.id);
    }
  }
  return "Lot assignment undone.";
}

function subdivisionOf(declarations: readonly Declaration[], fillId: string): SubdivisionDeclaration | null {
  for (const d of declarations) if (d.kind === DeclarationKind.Subdivision && d.fillId === fillId) return d;
  return null;
}

function isHolder(d: ManualMatchDeclaration): boolean {
  const [only, ...more] = d.legs;
  return d.target.kind === "open-intent" && only !== undefined && only.partId !== null && more.length === 0;
}

function holderOf(declarations: readonly Declaration[], fillId: string, partId: string): ManualMatchDeclaration | null {
  for (const d of declarations) {
    if (d.kind !== DeclarationKind.ManualMatch || !isHolder(d)) continue;
    const only = d.legs[0];
    if (only?.fillId === fillId && only.partId === partId) return d;
  }
  return null;
}

/** The next piece id: lot-2, lot-3, ... (the first split uses "lot"). */
function nextPieceId(existing: readonly string[]): string {
  for (let n = 2; ; n += 1) {
    const id = `lot-${n.toString()}`;
    if (!existing.includes(id)) return id;
  }
}
