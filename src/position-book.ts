import { Campaign, type UnmatchedCampaign } from "./campaign.ts";
import {
  DeclarationKind,
  ManualMatchDeclaration,
  MissingFillAcceptanceDeclaration,
  RollDeclaration,
  SubdivisionDeclaration,
  type Declaration,
  type ManualMatchTarget,
  type SubdivisionPartInput,
  type UnresolvedDeclaration,
} from "./declaration.ts";
import { Decimal } from "./decimal.ts";
import { DomainError } from "./domain-error.ts";
import { Fill } from "./fill.ts";
import { FillMatcher, type MissingFillFlag } from "./fill-matcher.ts";
import { Instant } from "./instant.ts";
import { Intent, intentIdFromLegIds } from "./intent.ts";
import { IntentType } from "./intent-type.ts";
import { type LegRef, legKey } from "./leg.ts";
import { Order } from "./order.ts";
import { Pnl } from "./pnl.ts";
import { UnmatchedLeg, type UnmatchedReason } from "./unmatched.ts";

export interface SubdivideInput {
  readonly fillId: string;
  readonly parts: readonly { readonly id: string; readonly quantity: string }[];
  readonly declaredAt: string;
}

export interface ManualMatchInput {
  readonly legs: readonly LegRef[];
  readonly target: ManualMatchTarget;
  readonly declaredAt: string;
}

export interface RollInput {
  readonly intentIds: readonly string[];
  readonly declaredAt: string;
}

export interface MissingFillAcceptanceInput {
  readonly orderId: string;
  readonly intentId: string;
  readonly declaredAt: string;
}

/**
 * The fills, orders, subdivisions, and other declarations for the book.
 * Deriving a snapshot does not change what it holds. Declarations are the
 * only mutable user state, and each one can be undone.
 *
 * No declaration accepted here, and no undo, is allowed to make `derive`
 * throw. Shape and conflict checks run first. Then the declaration is
 * added, a trial derive runs, and on any thrown error it is removed and
 * the error is rethrown as a DomainError.
 */
export class PositionBook {
  private readonly fills: Fill[] = [];
  private readonly orders: Order[] = [];
  private readonly fillIndex = new Map<string, Fill>();
  private readonly declarations: Declaration[] = [];

  addFill(fill: Fill): void {
    if (this.fillIndex.has(fill.id)) {
      throw new DomainError(`duplicate fill ${fill.id}`);
    }
    this.fills.push(fill);
    this.fillIndex.set(fill.id, fill);
  }

  addOrder(order: Order): void {
    if (this.orders.some((existing) => existing.id === order.id)) {
      throw new DomainError(`duplicate order ${order.id}`);
    }
    this.orders.push(order);
  }

  subdivide(input: SubdivideInput): SubdivisionDeclaration {
    const fill = this.requireFill(input.fillId);
    const parts: SubdivisionPartInput[] = input.parts.map((part) => ({
      id: part.id,
      quantity: Decimal.parse(part.quantity),
    }));
    const declaration = new SubdivisionDeclaration(
      input.fillId,
      parts,
      Instant.parse(input.declaredAt),
    );
    if (!declaration.partQuantity().eq(fill.quantity)) {
      throw new DomainError(
        `subdivision parts must sum to fill quantity ${fill.quantity.toString()}`,
      );
    }
    this.assertUnclaimedWhole(fill.id);
    if (this.subdivisionsOf(fill.id).length > 0) {
      throw new DomainError(`fill ${fill.id} already has a subdivision`);
    }
    this.adopt(declaration, input.declaredAt);
    return declaration;
  }

  manualMatch(input: ManualMatchInput): ManualMatchDeclaration {
    this.assertManualShape(input);
    const declaration = new ManualMatchDeclaration(
      input.legs,
      input.target,
      Instant.parse(input.declaredAt),
    );
    this.adopt(declaration, input.declaredAt);
    return declaration;
  }

  declareRoll(input: RollInput): RollDeclaration {
    if (input.intentIds.length === 0) {
      throw new DomainError("a roll needs an intent");
    }
    const snapshot = this.derive(input.declaredAt);
    for (const id of input.intentIds) {
      const intent = snapshot.intents.find((row) => row.id === id);
      if (!intent) throw new DomainError(`unknown intent ${id}`);
      if (intent.campaignId !== null) {
        throw new DomainError(`intent ${id} is already in campaign ${intent.campaignId}`);
      }
    }
    const declaration = new RollDeclaration(input.intentIds, Instant.parse(input.declaredAt));
    this.adopt(declaration, input.declaredAt);
    return declaration;
  }

  acceptMissingFill(input: MissingFillAcceptanceInput): MissingFillAcceptanceDeclaration {
    const snapshot = this.derive(input.declaredAt);
    const flagged = snapshot.missingFillFlags.some(
      (flag) => flag.orderId === input.orderId && flag.intentId === input.intentId,
    );
    if (!flagged) {
      throw new DomainError(
        `no missing-fill flag for order ${input.orderId} on intent ${input.intentId}`,
      );
    }
    const declaration = new MissingFillAcceptanceDeclaration(
      input.orderId,
      input.intentId,
      Instant.parse(input.declaredAt),
    );
    this.adopt(declaration, input.declaredAt);
    return declaration;
  }

  /**
   * Store declarations as they are, with no entry checks and no trial
   * derive. For replaying saved declarations onto a book (for example
   * after the tape changed). `derive` must stay total over anything this
   * loads.
   */
  loadDeclarations(list: readonly Declaration[]): void {
    this.declarations.push(...list);
  }

  undo(declarationId: string): void {
    const found = this.declarations.find((row) => row.id === declarationId);
    if (!found) throw new DomainError(`unknown declaration ${declarationId}`);
    const before = this.declarations.slice();
    const remove = new Set<string>([declarationId]);
    if (found.kind === DeclarationKind.Subdivision) {
      for (const other of this.declarations) {
        if (other.kind === DeclarationKind.ManualMatch && other.namesPartOf(found.fillId)) {
          remove.add(other.id);
        }
      }
    }
    const kept = this.declarations.filter((row) => !remove.has(row.id));
    this.declarations.length = 0;
    this.declarations.push(...kept);
    try {
      this.derive(TRIAL_AS_OF);
    } catch (error: unknown) {
      this.declarations.length = 0;
      this.declarations.push(...before);
      throw asDomainError(error);
    }
  }

  derive(asOf: string): BookSnapshot {
    const matched = new FillMatcher(
      this.fills,
      this.orders,
      this.declarations,
      Instant.parse(asOf),
    ).match();
    return new BookSnapshot(
      matched.intents,
      matched.campaigns,
      matched.unmatched,
      matched.missingFillFlags,
      matched.unmatchedCampaigns,
      matched.unresolvedDeclarations,
    );
  }

  storedDeclarations(): readonly Declaration[] {
    return this.declarations;
  }

  private adopt(declaration: Declaration, asOf: string): void {
    this.declarations.push(declaration);
    try {
      this.derive(asOf);
    } catch (error: unknown) {
      this.declarations.pop();
      throw asDomainError(error);
    }
  }

  private requireFill(id: string): Fill {
    const fill = this.fillIndex.get(id);
    if (!fill) throw new DomainError(`unknown fill ${id}`);
    return fill;
  }

  private subdivisionsOf(fillId: string): SubdivisionDeclaration[] {
    return this.declarations.filter(
      (row): row is SubdivisionDeclaration =>
        row.kind === DeclarationKind.Subdivision && row.fillId === fillId,
    );
  }

  private assertUnclaimedWhole(fillId: string): void {
    for (const row of this.declarations) {
      if (row.kind === DeclarationKind.ManualMatch) {
        if (row.legs.some((leg) => leg.fillId === fillId && leg.partId === null)) {
          throw new DomainError(`fill ${fillId} is already claimed`);
        }
      }
    }
  }

  private assertLegClaimable(ref: LegRef): void {
    const key = legKey(ref.fillId, ref.partId);
    const subdivided = this.subdivisionsOf(ref.fillId).length > 0;
    if (ref.partId === null && subdivided) {
      throw new DomainError(`fill ${ref.fillId} is subdivided; name its parts`);
    }
    if (ref.partId !== null && !subdivided) {
      throw new DomainError(`fill ${ref.fillId} has no subdivision`);
    }
    if (ref.partId !== null) {
      const sub = this.subdivisionsOf(ref.fillId)[0];
      if (sub && !sub.parts.some((part) => part.id === ref.partId)) {
        throw new DomainError(`unknown part ${key}`);
      }
    }
    for (const row of this.declarations) {
      if (row.kind !== DeclarationKind.ManualMatch) continue;
      for (const leg of row.legs) {
        if (leg.fillId !== ref.fillId) continue;
        if (leg.partId === ref.partId || leg.partId === null || ref.partId === null) {
          throw new DomainError(`${key} is already claimed`);
        }
      }
    }
  }

  /**
   * Closed targets need opening legs and closing legs that balance.
   * Open targets need opening legs and no closing legs. A campaign target
   * needs an existing roll and one of those two shapes, and it must not
   * move an intent into a different campaign.
   */
  private assertManualShape(input: ManualMatchInput): void {
    if (input.legs.length === 0) {
      throw new DomainError("a manual match needs a leg");
    }
    const seen = new Set<string>();
    for (const ref of input.legs) {
      const key = legKey(ref.fillId, ref.partId);
      if (seen.has(key)) throw new DomainError(`manual match names ${key} twice`);
      seen.add(key);
    }
    const accounts = new Set<string>();
    const instruments = new Set<string>();
    const opens: LegRef[] = [];
    const closes: LegRef[] = [];
    let openType: IntentType | null = null;
    for (const ref of input.legs) {
      const fill = this.requireFill(ref.fillId);
      accounts.add(fill.accountKey);
      instruments.add(fill.instrumentKey());
      this.assertLegClaimable(ref);
      const role = fill.role();
      if (role.kind === "open") {
        if (openType !== null && openType !== role.intentType) {
          throw new DomainError("opening legs must share one intent type");
        }
        openType = role.intentType;
        opens.push(ref);
      } else if (role.kind === "close" || role.kind === "outside-default") {
        closes.push(ref);
      } else if (role.kind === "unknown-effect") {
        throw new DomainError(`fill ${fill.id} has an unknown effect and cannot be matched`);
      } else {
        throw new DomainError(`fill ${fill.id} is unclassified and cannot be matched`);
      }
    }
    if (accounts.size !== 1) throw new DomainError("a match cannot cross accounts");
    if (instruments.size !== 1) throw new DomainError("a match cannot mix instruments");
    if (opens.length === 0) throw new DomainError("a manual match needs an opening leg");
    const target = input.target;
    if (target.kind === "campaign") {
      const roll = this.rollById(target.rollId);
      if (!roll) throw new DomainError(`unknown roll ${target.rollId}`);
      this.assertSameCampaign(opens, roll, input.declaredAt);
    }
    if (closes.length === 0) {
      if (target.kind === "closed-intent") {
        throw new DomainError("a closed-intent match needs a closing leg");
      }
      return;
    }
    if (target.kind === "open-intent") {
      throw new DomainError("an open-intent match cannot include closing legs");
    }
    for (const ref of closes) {
      const fill = this.requireFill(ref.fillId);
      const role = fill.role();
      if (role.kind === "close" && openType !== null && role.intentType !== openType) {
        throw new DomainError(`fill ${fill.id} closes ${role.intentType}, not ${openType}`);
      }
      if (role.kind === "outside-default" && openType !== IntentType.LongStock) {
        throw new DomainError(`fill ${fill.id} cannot close a ${openType ?? "unknown"} intent`);
      }
    }
    const openQty = this.sumQuantities(opens);
    const closeQty = this.sumQuantities(closes);
    if (!openQty.eq(closeQty)) {
      throw new DomainError(
        `closing quantity ${closeQty.toString()} does not balance opening quantity ${openQty.toString()}`,
      );
    }
  }

  private assertSameCampaign(opens: readonly LegRef[], roll: RollDeclaration, asOf: string): void {
    const intentId = intentIdFromLegIds(opens.map((ref) => legKey(ref.fillId, ref.partId)));
    const snapshot = this.derive(asOf);
    const existing = snapshot.intents.find((intent) => intent.id === intentId);
    if (existing?.campaignId && existing.campaignId !== roll.campaignId) {
      throw new DomainError(
        `intent ${intentId} is already in campaign ${existing.campaignId}`,
      );
    }
    for (const other of this.declarations) {
      if (other.kind !== DeclarationKind.Roll) continue;
      if (!other.intentIds.includes(intentId)) continue;
      if (other.campaignId !== roll.campaignId) {
        throw new DomainError(`intent ${intentId} is already in campaign ${other.campaignId}`);
      }
    }
  }

  private rollById(rollId: string): RollDeclaration | undefined {
    return this.declarations.find(
      (row): row is RollDeclaration => row.kind === DeclarationKind.Roll && row.id === rollId,
    );
  }

  private sumQuantities(refs: readonly LegRef[]): Decimal {
    return refs.reduce((sum, ref) => sum.add(this.quantityOf(ref)), Decimal.zero());
  }

  private quantityOf(ref: LegRef): Decimal {
    const fill = this.requireFill(ref.fillId);
    if (ref.partId === null) return fill.quantity;
    const sub = this.subdivisionsOf(ref.fillId)[0];
    const part = sub?.parts.find((row) => row.id === ref.partId);
    if (!part) throw new DomainError(`unknown part ${legKey(ref.fillId, ref.partId)}`);
    return part.quantity;
  }
}

/** Far enough ahead that a trial derive only checks structure, not a clock. */
const TRIAL_AS_OF = "9999-01-01T00:00:00Z";

function asDomainError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  const message = error instanceof Error ? error.message : "derive failed";
  return new DomainError(message);
}

/** The derived book: intents, campaigns, unmatched legs, and flags. */
export class BookSnapshot {
  readonly intents: readonly Intent[];
  readonly campaigns: readonly Campaign[];
  readonly unmatched: readonly UnmatchedLeg[];
  readonly missingFillFlags: readonly MissingFillFlag[];
  readonly unmatchedCampaigns: readonly UnmatchedCampaign[];
  readonly unresolvedDeclarations: readonly UnresolvedDeclaration[];

  constructor(
    intents: readonly Intent[],
    campaigns: readonly Campaign[],
    unmatched: readonly UnmatchedLeg[],
    missingFillFlags: readonly MissingFillFlag[],
    unmatchedCampaigns: readonly UnmatchedCampaign[],
    unresolvedDeclarations: readonly UnresolvedDeclaration[],
  ) {
    this.intents = intents;
    this.campaigns = campaigns;
    this.unmatched = unmatched;
    this.missingFillFlags = missingFillFlags;
    this.unmatchedCampaigns = unmatchedCampaigns;
    this.unresolvedDeclarations = unresolvedDeclarations;
  }

  get missingFillOrderIds(): readonly string[] {
    return [...new Set(this.missingFillFlags.map((flag) => flag.orderId))];
  }

  /** Sum of closed intents. Open intents contribute nothing, fees included. */
  realizedPnl(currency = "USD"): Pnl {
    return this.intents.reduce((sum, intent) => {
      const realized = intent.realizedPnl;
      return realized ? sum.add(realized) : sum;
    }, Pnl.zero(currency));
  }

  unmatchedOf(reason: UnmatchedReason): readonly UnmatchedLeg[] {
    return this.unmatched.filter((row) => row.reason === reason);
  }
}
