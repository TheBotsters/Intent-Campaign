import { Campaign, type UnmatchedCampaign } from "./campaign.ts";
import { Contract } from "./contract.ts";
import { Decimal } from "./decimal.ts";
import {
  DeclarationKind,
  type Declaration,
  type ManualMatchDeclaration,
  type MissingFillAcceptanceDeclaration,
  type RollDeclaration,
  type SubdivisionDeclaration,
  type UnresolvedDeclaration,
} from "./declaration.ts";
import { DomainError } from "./domain-error.ts";
import { Fill, FillOrigin } from "./fill.ts";
import { Instant } from "./instant.ts";
import { Intent, intentIdFrom } from "./intent.ts";
import { IntentType } from "./intent-type.ts";
import { AssignedLeg } from "./leg.ts";
import { missingFillFlags, type MissingFillFlag } from "./missing-fill.ts";
import { openIntentsAt, openLotsAt, openingQuantityAt } from "./open-at.ts";
import { Order } from "./order.ts";
import { splitProRata } from "./pro-rata.ts";
import {
  CampaignReason,
  CloseReason,
  UnmatchedCampaignReason,
  UnresolvedDeclarationReason,
} from "./reasons.ts";
import { Stock } from "./stock.ts";
import { UnmatchedLeg, UnmatchedReason } from "./unmatched.ts";

export type { MissingFillFlag } from "./missing-fill.ts";

export interface MatchResult {
  readonly intents: Intent[];
  readonly campaigns: Campaign[];
  readonly unmatched: UnmatchedLeg[];
  readonly missingFillFlags: MissingFillFlag[];
  readonly unmatchedCampaigns: UnmatchedCampaign[];
  readonly unresolvedDeclarations: UnresolvedDeclaration[];
}

/**
 * Turns fills, declarations, and read-only order facts into Intents,
 * Campaigns, the unmatched list, campaign flags, and unresolved
 * declaration flags.
 *
 * Declarations are applied first. Auto-match runs only on legs and
 * quantities no declaration has claimed. A fill with a subdivision is
 * never used whole: its parts are placed only by manual matches, and
 * unnamed parts stay unmatched. The matcher never auto-creates an intent
 * from parts.
 *
 * Scale-in, reversal, close candidates, assignment, worthless expiration,
 * and stock-lot counting all call openIntentsAt (stock lots via
 * openLotsAt). That is the only open-at-time window. An intent is open
 * from its first opening leg until the fill that closes it, including a
 * straddling intent and one a manual match closes later. A later-opening
 * hand-built intent is ignored.
 *
 * Rules 1 and 2 ask that window first. More than one intent of the close's
 * type is unmatched as ambiguous-close. The matcher does not pick. Exactly
 * one that is already hand-closed is target-already-matched. Exactly one
 * that still adds an opening leg after the fill is target-not-yet-complete.
 * Exactly one that is still open, with every opening leg before the fill
 * and equal counts, auto-closes. A different count is partial-close or
 * over-close. None is close-with-no-open. Refinement does not relabel an
 * ambiguous-close, or the rows grouped with it, as sum-of-several. That
 * check reads the reason the row already has, before any quantity is counted.
 *
 * An open intent that already exists — including one hand-built from
 * parts or from several fills — is auto-closed by a later fill when the
 * counts match, the close is after every opening leg, and it is the only
 * such intent open at that time for that account, instrument, and type.
 * A stock sale auto-closes only when exactly one lot is open at that time
 * and the sale equals that lot. A sole lot whose intent a manual match
 * closes later is target-already-matched, for the sale and for
 * call-assignment shares. The option side of rule 4 still closes.
 *
 * Rule 4's option side and share side are independent. The option closes
 * by assignment when the five conditions hold and the option leg is
 * unclaimed, even if the share leg was hand-matched, subdivided, or goes
 * unmatched. The delivered shares must be in the same account as the
 * short option. Unclaimed shares then follow rule 3; claimed shares stay
 * where the user put them. If the option side is not presumed, unclaimed
 * legs of the activity go unmatched as assignment-conditions-failed.
 *
 * A stored declaration that has lost its referent is flagged as an
 * unresolved declaration. Its legs go back to auto-match or unmatched.
 * match() does not throw for that.
 */
export class FillMatcher {
  private readonly fills: readonly Fill[];
  private readonly orders: readonly Order[];
  private readonly declarations: readonly Declaration[];
  private readonly asOf: Instant;
  private readonly fillIndex = new Map<string, Fill>();
  private readonly placed = new Set<string>();
  private readonly blockedWholes = new Set<string>();
  private readonly appliedSubs = new Map<string, SubdivisionDeclaration>();
  private intents: Intent[] = [];
  private unmatched: UnmatchedLeg[] = [];
  private readonly processedActivities = new Set<string>();

  constructor(
    fills: readonly Fill[],
    orders: readonly Order[],
    declarations: readonly Declaration[],
    asOf: Instant,
  ) {
    this.fills = fills;
    this.orders = orders;
    this.declarations = declarations;
    this.asOf = asOf;
    for (const fill of fills) this.fillIndex.set(fill.id, fill);
  }

  match(): MatchResult {
    const unresolved = this.applyDeclarations();
    this.walkRemaining();
    this.collectSubdivisionParts();
    this.refineSumOfSeveral();
    this.intents = this.applyRolls(this.intents);
    const flags = missingFillFlags(this.orders, this.fills, this.intents, this.acceptances());
    const hold = new Set(flags.map((flag) => flag.intentId));
    if (hold.size > 0) {
      this.intents = this.intents.map((intent) =>
        hold.has(intent.id) ? intent.holdForMissingTape() : intent,
      );
    }
    this.intents = this.flagPastExpiration(this.intents);
    return {
      intents: [...this.intents].sort(compareIntents),
      campaigns: this.campaignsFrom(this.intents),
      unmatched: [...this.unmatched].sort(compareUnmatched),
      missingFillFlags: flags,
      unmatchedCampaigns: this.campaignFlags(this.intents),
      unresolvedDeclarations: unresolved.sort(compareUnresolved),
    };
  }

  private subdivisions(): SubdivisionDeclaration[] {
    return this.declarations.filter(
      (declaration): declaration is SubdivisionDeclaration =>
        declaration.kind === DeclarationKind.Subdivision,
    );
  }

  private manualMatches(): ManualMatchDeclaration[] {
    return this.declarations.filter(
      (declaration): declaration is ManualMatchDeclaration =>
        declaration.kind === DeclarationKind.ManualMatch,
    );
  }

  private rolls(): RollDeclaration[] {
    return this.declarations.filter(
      (declaration): declaration is RollDeclaration =>
        declaration.kind === DeclarationKind.Roll,
    );
  }

  private acceptances(): MissingFillAcceptanceDeclaration[] {
    return this.declarations.filter(
      (declaration): declaration is MissingFillAcceptanceDeclaration =>
        declaration.kind === DeclarationKind.MissingFillAcceptance,
    );
  }

  private applyDeclarations(): UnresolvedDeclaration[] {
    const unresolved: UnresolvedDeclaration[] = [];
    this.applySubdivisions(unresolved);
    this.applyManualMatches(unresolved);
    return unresolved;
  }

  private applySubdivisions(unresolved: UnresolvedDeclaration[]): void {
    for (const sub of this.subdivisions()) {
      const fill = this.fillIndex.get(sub.fillId);
      const named = [{ fillId: sub.fillId, partId: null }];
      if (!fill) {
        unresolved.push(unresolvedRow(sub, named, UnresolvedDeclarationReason.FillMissing));
        continue;
      }
      if (!sub.partQuantity().eq(fill.quantity)) {
        unresolved.push(unresolvedRow(sub, named, UnresolvedDeclarationReason.PartsDoNotSum));
        continue;
      }
      if (this.appliedSubs.has(sub.fillId)) {
        unresolved.push(unresolvedRow(sub, named, UnresolvedDeclarationReason.ShapeInvalid));
        continue;
      }
      this.appliedSubs.set(sub.fillId, sub);
      this.blockedWholes.add(sub.fillId);
    }
  }

  private applyManualMatches(unresolved: UnresolvedDeclaration[]): void {
    for (const match of this.manualMatches()) {
      const resolved = this.resolveManualLegs(match);
      if (resolved.reason) {
        unresolved.push(unresolvedRow(match, match.legs, resolved.reason));
        continue;
      }
      const legs = resolved.legs;
      const accounts = new Set(legs.map((leg) => leg.fill.accountKey));
      if (accounts.size !== 1) {
        unresolved.push(
          unresolvedRow(match, match.legs, UnresolvedDeclarationReason.LegsCrossAccounts),
        );
        continue;
      }
      if (legs.some((leg) => this.placed.has(leg.id))) {
        unresolved.push(unresolvedRow(match, match.legs, UnresolvedDeclarationReason.ShapeInvalid));
        continue;
      }
      try {
        const intent = intentFromManual(legs, match);
        this.intents.push(intent);
        for (const leg of legs) this.placed.add(leg.id);
      } catch (error: unknown) {
        if (error instanceof DomainError) {
          unresolved.push(
            unresolvedRow(match, match.legs, UnresolvedDeclarationReason.ShapeInvalid),
          );
          continue;
        }
        throw error;
      }
    }
  }

  private resolveManualLegs(
    match: ManualMatchDeclaration,
  ):
    | { readonly legs: AssignedLeg[]; readonly reason?: undefined }
    | { readonly legs?: undefined; readonly reason: UnresolvedDeclarationReason } {
    const legs: AssignedLeg[] = [];
    for (const ref of match.legs) {
      const fill = this.fillIndex.get(ref.fillId);
      if (!fill) return { reason: UnresolvedDeclarationReason.FillMissing };
      if (ref.partId === null) {
        if (this.blockedWholes.has(ref.fillId)) {
          return { reason: UnresolvedDeclarationReason.ShapeInvalid };
        }
        legs.push(AssignedLeg.whole(fill));
        continue;
      }
      const sub = this.appliedSubs.get(ref.fillId);
      if (!sub) return { reason: UnresolvedDeclarationReason.SubdivisionMissing };
      const part = expandParts(fill, sub).find((row) => row.partId === ref.partId);
      if (!part) return { reason: UnresolvedDeclarationReason.PartMissing };
      legs.push(part);
    }
    if (legs.length === 0) return { reason: UnresolvedDeclarationReason.ShapeInvalid };
    return { legs };
  }

  private walkRemaining(): void {
    const remaining = [...this.fills]
      .filter((fill) => !this.blockedWholes.has(fill.id) && !this.placed.has(fill.id))
      .sort((left, right) => Fill.compare(left, right));
    for (const fill of remaining) {
      if (this.placed.has(fill.id)) continue;
      if (this.processedActivities.has(fill.activityId) && fill.origin !== FillOrigin.Trade) {
        continue;
      }
      if (fill.origin === FillOrigin.Assignment) {
        this.processAssignment(fill.activityId);
        continue;
      }
      if (fill.origin === FillOrigin.Expiration) {
        this.processExpiration(fill);
        continue;
      }
      if (fill.origin === FillOrigin.UnclassifiedDelivery) {
        this.markUnmatched(AssignedLeg.whole(fill), UnmatchedReason.ExpirationUnclear);
        continue;
      }
      this.processTrade(fill);
    }
  }

  private processTrade(fill: Fill): void {
    const role = fill.role();
    const leg = AssignedLeg.whole(fill);
    if (role.kind === "unknown-effect") {
      this.markUnmatched(leg, UnmatchedReason.UnknownEffect);
      return;
    }
    if (role.kind === "unclassified") {
      this.markUnmatched(leg, UnmatchedReason.ExpirationUnclear);
      return;
    }
    if (role.kind === "outside-default") {
      this.markUnmatched(leg, UnmatchedReason.ShortStock);
      return;
    }
    if (role.kind === "open") {
      this.openTrade(fill, leg, role.intentType);
      return;
    }
    this.closeTrade(fill, leg, role.intentType);
  }

  private openTrade(fill: Fill, leg: AssignedLeg, type: IntentType): void {
    if (this.openAt(fill, type).length > 0) {
      this.markUnmatched(leg, UnmatchedReason.ScaleIn);
      return;
    }
    if (this.otherTypeOpen(fill, type)) {
      this.markUnmatched(leg, UnmatchedReason.Reversal);
      return;
    }
    const intent = Intent.open({
      id: intentIdFrom([leg]),
      type,
      instrument: fill.instrument,
      accountKey: fill.accountKey,
      opens: [leg],
    });
    this.intents.push(intent);
    this.placed.add(leg.id);
  }

  /**
   * Close an existing open intent. Hand-built intents count: parts and
   * several opening fills are already one intent. The candidate set is
   * openIntentsAt for this type, including a straddling intent and one a
   * manual match closes later. More than one is ambiguous-close. Exactly
   * one that is already hand-closed is target-already-matched. Exactly one
   * that still has an opening leg after this fill is
   * target-not-yet-complete. Exactly one that is still open, complete, and
   * the same count may take it.
   */
  private closeTrade(fill: Fill, leg: AssignedLeg, type: IntentType): void {
    if (type === IntentType.LongStock) {
      this.closeStockSale(fill, leg);
      return;
    }
    const openAt = this.openAt(fill, type);
    if (openAt.length === 0) {
      this.markUnmatched(leg, UnmatchedReason.CloseWithNoOpen);
      return;
    }
    if (openAt.length > 1) {
      this.markUnmatched(leg, UnmatchedReason.AmbiguousClose);
      return;
    }
    const only = openAt[0];
    if (!only) {
      this.markUnmatched(leg, UnmatchedReason.CloseWithNoOpen);
      return;
    }
    if (only.state !== "open") {
      this.markUnmatched(leg, UnmatchedReason.TargetAlreadyMatched);
      return;
    }
    if (!this.everyOpeningBefore(only, fill)) {
      this.markUnmatched(leg, UnmatchedReason.TargetNotYetComplete);
      return;
    }
    if (!leg.quantity.eq(only.openQuantity)) {
      this.markUnmatched(
        leg,
        leg.quantity.cmp(only.openQuantity) < 0
          ? UnmatchedReason.PartialClose
          : UnmatchedReason.OverClose,
      );
      return;
    }
    const closed = only.closeWith([leg], CloseReason.FullMatch);
    this.replaceIntent(only, closed);
    this.placed.add(leg.id);
  }

  private closeStockSale(fill: Fill, leg: AssignedLeg): void {
    const decision = this.stockAutoClose(
      fill,
      leg.quantity,
      UnmatchedReason.MultiLotStockSale,
      UnmatchedReason.CloseWithNoOpen,
    );
    if ("reason" in decision) {
      this.markUnmatched(leg, decision.reason);
      return;
    }
    const closed = decision.intent.closeWith([leg], CloseReason.FullMatch);
    this.replaceIntent(decision.intent, closed);
    this.placed.add(leg.id);
  }

  private processAssignment(activityId: string): void {
    this.processedActivities.add(activityId);
    const fills = this.fills.filter(
      (fill) => fill.activityId === activityId && fill.origin === FillOrigin.Assignment,
    );
    const optionFills = fills.filter((fill) => fill.instrument instanceof Contract);
    const stockFills = fills.filter((fill) => fill.instrument instanceof Stock);
    const optionFill = optionFills[0];
    const stockFill = stockFills[0];
    const optionBlocked = optionFill !== undefined && this.isBlocked(optionFill);
    const short = this.assignmentShort(optionFills, stockFills, optionFill, stockFill);

    if (!optionBlocked && optionFill && short) {
      const optionLeg = AssignedLeg.whole(optionFill);
      const closed = short.closeWith([optionLeg], CloseReason.Assignment);
      this.replaceIntent(short, closed);
      this.placed.add(optionLeg.id);
      if (stockFill && !this.isBlocked(stockFill)) {
        this.placeAssignmentShares(stockFill, optionFill);
      }
      return;
    }

    this.failUnpresumedAssignment(fills, optionFill, optionBlocked);
  }

  /**
   * The five assignment facts plus exactly one currently-open short that
   * was open at the option fill's time. The share leg must be the same
   * account as the short. Share-leg claimed status is not a condition:
   * the stock fill's quantity, price, and side are read from the tape
   * even when that leg is hand-matched or subdivided.
   */
  private assignmentShort(
    optionFills: readonly Fill[],
    stockFills: readonly Fill[],
    optionFill: Fill | undefined,
    stockFill: Fill | undefined,
  ): Intent | null {
    if (optionFills.length !== 1 || stockFills.length !== 1 || !optionFill || !stockFill) {
      return null;
    }
    if (stockFill.accountKey !== optionFill.accountKey) return null;
    const contract = optionFill.instrument;
    if (!(contract instanceof Contract)) return null;
    const optionRole = optionFill.role();
    if (optionRole.kind === "close" && optionRole.intentType === IntentType.LongOption) {
      return null;
    }
    const openAt = this.openAt(optionFill, IntentType.ShortOption);
    if (openAt.length !== 1) return null;
    const short = openAt[0];
    if (!short || short.state !== "open") return null;
    if (!this.everyOpeningBefore(short, optionFill)) return null;
    if (!optionFill.quantity.eq(short.openQuantity)) return null;
    const shareCount = optionFill.quantity.mul(Decimal.fromBigInt(contract.multiplier));
    if (!stockFill.quantity.eq(shareCount) || !stockFill.price.amount.eq(contract.strike)) {
      return null;
    }
    const call = contract.right === "call";
    const put = contract.right === "put";
    const stockSideOk =
      (call && stockFill.side === "sell") || (put && stockFill.side === "buy");
    if (!stockSideOk) return null;
    return short;
  }

  private placeAssignmentShares(stockFill: Fill, optionFill: Fill): void {
    const stockLeg = AssignedLeg.whole(stockFill);
    const contract = optionFill.instrument;
    if (!(contract instanceof Contract) || contract.right === "put") {
      const stockIntent = Intent.open({
        id: intentIdFrom([stockLeg]),
        type: IntentType.LongStock,
        instrument: stockFill.instrument,
        accountKey: stockFill.accountKey,
        opens: [stockLeg],
      });
      this.intents.push(stockIntent);
      this.placed.add(stockLeg.id);
      return;
    }
    const decision = this.stockAutoClose(
      stockFill,
      stockFill.quantity,
      UnmatchedReason.CallAssignmentSharesAcrossLots,
      UnmatchedReason.ShortStock,
    );
    if ("reason" in decision) {
      this.markUnmatched(stockLeg, decision.reason);
      return;
    }
    const stockClosed = decision.intent.closeWith([stockLeg], CloseReason.FullMatch);
    this.replaceIntent(decision.intent, stockClosed);
    this.placed.add(stockLeg.id);
  }

  private failUnpresumedAssignment(
    fills: readonly Fill[],
    optionFill: Fill | undefined,
    optionBlocked: boolean,
  ): void {
    if (!optionBlocked && optionFill) {
      const role = optionFill.role();
      if (role.kind === "close" && role.intentType === IntentType.LongOption) {
        this.failAssignment(fills, UnmatchedReason.LongOptionExercised);
        return;
      }
      if (this.openAt(optionFill, IntentType.ShortOption).length === 0) {
        this.failAssignment(fills, UnmatchedReason.MissingOpen);
        return;
      }
    }
    this.failAssignment(fills, UnmatchedReason.AssignmentConditionsFailed);
  }

  private processExpiration(fill: Fill): void {
    const leg = AssignedLeg.whole(fill);
    const role = fill.role();
    if (role.kind === "unclassified") {
      this.markUnmatched(leg, UnmatchedReason.ExpirationUnclear);
      return;
    }
    if (role.kind !== "close") {
      this.markUnmatched(leg, UnmatchedReason.ExpirationUnclear);
      return;
    }
    if (!(fill.instrument instanceof Contract) || !fill.price.amount.isZero()) {
      this.markUnmatched(leg, UnmatchedReason.ExpirationUnclear);
      return;
    }
    // Decision 2 (Dec 14 2026): a long option's expiration row closes the long
    // intent at $0 under the same near-certainty conditions as a short's.
    // Anything less certain stays unmatched as expiration-unclear.
    const openAt = this.openAt(fill, role.intentType);
    if (openAt.length !== 1) {
      this.markUnmatched(leg, UnmatchedReason.ExpirationUnclear);
      return;
    }
    const target = openAt[0];
    if (
      !target ||
      target.state !== "open" ||
      !this.everyOpeningBefore(target, fill) ||
      !fill.quantity.eq(target.openQuantity)
    ) {
      this.markUnmatched(leg, UnmatchedReason.ExpirationUnclear);
      return;
    }
    const closed = target.closeWith([leg], CloseReason.WorthlessExpiration);
    this.replaceIntent(target, closed);
    this.placed.add(leg.id);
  }

  private failAssignment(fills: readonly Fill[], reason: UnmatchedReason): void {
    for (const fill of fills) {
      if (this.placed.has(fill.id) || this.blockedWholes.has(fill.id)) continue;
      this.markUnmatched(AssignedLeg.whole(fill), reason);
    }
  }

  private collectSubdivisionParts(): void {
    for (const sub of this.appliedSubs.values()) {
      const fill = this.fillIndex.get(sub.fillId);
      if (!fill) continue;
      const parts = expandParts(fill, sub);
      for (const part of parts) {
        if (this.placed.has(part.id)) continue;
        this.markUnmatched(part, UnmatchedReason.UnmatchedSubdivisionPart);
      }
    }
  }

  /**
   * Relabel unmatched rows as sum-of-several only when no candidate row
   * entered as ambiguous-close, the same-type quantity open at the latest
   * row equals the close quantity, and either several opens sum to that
   * close or several closes sum to that open.
   *
   * The ambiguous-close check is first, before any quantity is counted. It
   * reads the reason each candidate row already has: a whole fill whose
   * entry reason is scale-in, partial-close, over-close, or
   * ambiguous-close. If any of those is ambiguous-close, the group is not
   * a sum and no row is relabelled. A partial-close, an over-close, or a
   * scale-in is not treated as ambiguous. The walk assigns partial-close
   * and over-close only when exactly one intent was open, and scale-in is
   * an opening fill. A scale-in that cannot be attributed keeps the label
   * scale-in; that is not an ambiguous close.
   *
   * Opening legs after that row, and the other type on the same contract,
   * are not counted. A scale-in counts only when the intent it belongs to
   * is still open at that latest row (`openIntentsAt`). A close counts
   * only when `openIntentsAt` says an intent of that type was open at that
   * close's own time, and the close is not earlier than the group's
   * opening context. A close-with-no-open row never counts. A close that
   * does not balance keeps its own reason.
   */
  private refineSumOfSeveral(): void {
    const candidates = this.unmatched.filter(
      (row) => row.partId === null && sumRole(row.fill) !== null && isSumCandidate(row.reason),
    );
    const groups = groupBy(candidates, (row) => {
      const type = sumRole(row.fill);
      return `${row.fill.groupKey()}\0${type ?? ""}`;
    });
    for (const rows of groups.values()) {
      if (rows.some((row) => row.reason === UnmatchedReason.AmbiguousClose)) continue;
      const first = rows[0];
      if (!first) continue;
      const latest = rows.reduce((best, row) =>
        Fill.compare(row.fill, best.fill) > 0 ? row : best,
      );
      const type = sumRole(latest.fill);
      if (!type) continue;
      const query = {
        accountKey: latest.fill.accountKey,
        instrumentKey: latest.fill.instrumentKey(),
        type,
      };
      const openIntents = openIntentsAt(this.intents, query, latest.fill);
      const bookedQty = openIntents.reduce(
        (sum, intent) => sum.add(openingQuantityAt(intent, latest.fill)),
        Decimal.zero(),
      );
      const extraOpens = rows.filter(
        (row) =>
          row.reason === UnmatchedReason.ScaleIn &&
          scaleInCounts(row, this.intents, type, openIntents),
      );
      const context = openingContext(openIntents, extraOpens);
      const closes = rows.filter((row) => sumCloseCounts(row, this.intents, type, context));
      const openQty = extraOpens.reduce((sum, row) => sum.add(row.quantity), bookedQty);
      const closeQty = closes.reduce((sum, row) => sum.add(row.quantity), Decimal.zero());
      const openCount = extraOpens.length + openIntents.length;
      if (
        openQty.isPositive() &&
        closeQty.isPositive() &&
        openQty.eq(closeQty) &&
        (openCount > 1 || closes.length > 1)
      ) {
        for (const row of [...extraOpens, ...closes]) {
          rowAs(this.unmatched, row, UnmatchedReason.SumOfSeveral);
        }
      }
    }
  }

  private applyRolls(intents: Intent[]): Intent[] {
    let next = intents;
    for (const roll of this.rolls()) {
      const ids = new Set(roll.intentIds);
      next = next.map((intent) => {
        if (!ids.has(intent.id)) return intent;
        if (intent.campaignId !== null && intent.campaignId !== roll.campaignId) return intent;
        return intent.joinCampaign(roll.campaignId, CampaignReason.Roll);
      });
    }
    return next;
  }

  private flagPastExpiration(intents: Intent[]): Intent[] {
    return intents.map((intent) => {
      if (intent.state !== "open") return intent;
      if (!(intent.instrument instanceof Contract)) return intent;
      if (!intent.instrument.isPastExpiration(this.asOf)) return intent;
      return intent.flagOpenPastExpiration();
    });
  }

  private campaignsFrom(intents: readonly Intent[]): Campaign[] {
    const groups = new Map<string, Intent[]>();
    for (const intent of intents) {
      if (intent.campaignId === null) continue;
      const list = groups.get(intent.campaignId) ?? [];
      list.push(intent);
      groups.set(intent.campaignId, list);
    }
    const campaigns: Campaign[] = [];
    for (const [id, members] of groups) {
      const reason = members[0]?.campaignReason;
      if (!reason) continue;
      campaigns.push(new Campaign(id, reason, [...members].sort(compareIntents)));
    }
    campaigns.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    return campaigns;
  }

  /**
   * Campaigns that need a person: the roll was undone, or it names an
   * intent that is not in the book. A roll whose named intents are all
   * present is not flagged.
   */
  private campaignFlags(intents: readonly Intent[]): UnmatchedCampaign[] {
    const rolls = this.rolls();
    const rollByCampaign = new Map(rolls.map((roll) => [roll.campaignId, roll]));
    const members = new Map<string, Intent[]>();
    for (const intent of intents) {
      if (intent.campaignId === null) continue;
      const list = members.get(intent.campaignId) ?? [];
      list.push(intent);
      members.set(intent.campaignId, list);
    }
    const flags: UnmatchedCampaign[] = [];
    const seen = new Set<string>();
    for (const [campaignId, group] of members) {
      seen.add(campaignId);
      const roll = rollByCampaign.get(campaignId);
      const intentIds = group.map((intent) => intent.id).sort();
      if (!roll) {
        flags.push({
          campaignId,
          rollId: null,
          intentIds,
          missingIntentIds: [],
          reason: UnmatchedCampaignReason.RollUndone,
        });
        continue;
      }
      const present = new Set(intentIds);
      const missingIntentIds = roll.intentIds.filter((id) => !present.has(id)).sort();
      if (missingIntentIds.length === 0) continue;
      flags.push({
        campaignId,
        rollId: roll.id,
        intentIds,
        missingIntentIds,
        reason: UnmatchedCampaignReason.RollNamesMissingIntent,
      });
    }
    const intentIdSet = new Set(intents.map((intent) => intent.id));
    for (const roll of rolls) {
      if (seen.has(roll.campaignId)) continue;
      const missingIntentIds = roll.intentIds.filter((id) => !intentIdSet.has(id)).sort();
      if (missingIntentIds.length === 0) continue;
      flags.push({
        campaignId: roll.campaignId,
        rollId: roll.id,
        intentIds: roll.intentIds.filter((id) => intentIdSet.has(id)).sort(),
        missingIntentIds,
        reason: UnmatchedCampaignReason.RollNamesMissingIntent,
      });
    }
    flags.sort((left, right) =>
      left.campaignId < right.campaignId ? -1 : left.campaignId > right.campaignId ? 1 : 0,
    );
    return flags;
  }

  /** The one open-at-time window. Same account, instrument, and type. */
  private openAt(fill: Fill, type: IntentType): Intent[] {
    return openIntentsAt(
      this.intents,
      { accountKey: fill.accountKey, instrumentKey: fill.instrumentKey(), type },
      fill,
    );
  }

  /** Another intent type open at this fill, for a reversal. */
  private otherTypeOpen(fill: Fill, type: IntentType): boolean {
    const types = [IntentType.ShortOption, IntentType.LongOption, IntentType.LongStock];
    return types.some((candidate) => candidate !== type && this.openAt(fill, candidate).length > 0);
  }

  /**
   * Every opening leg is strictly before the fill. This is the close
   * completeness check, not the open-at window. A tie does not count as before.
   */
  private everyOpeningBefore(intent: Intent, fill: Fill): boolean {
    return intent.openingLegs.every((leg) => Fill.compare(leg.fill, fill) < 0);
  }

  /**
   * Auto-close stock only when exactly one lot is open at the fill's time
   * and its size equals the sale. More than one open lot is unmatched even
   * when one of them equals the sale. There is no pick by size. A sole lot
   * whose intent a manual match closes later is target-already-matched. A
   * sole lot whose intent still adds a buy after the fill is
   * target-not-yet-complete.
   */
  private stockAutoClose(
    fill: Fill,
    quantity: Decimal,
    severalLots: UnmatchedReason,
    noLot: UnmatchedReason,
  ): { readonly intent: Intent } | { readonly reason: UnmatchedReason } {
    const lots = openLotsAt(
      this.intents,
      { accountKey: fill.accountKey, instrumentKey: fill.instrumentKey() },
      fill,
    );
    const only = lots[0];
    if (lots.length === 0 || !only) return { reason: noLot };
    if (lots.length !== 1) return { reason: severalLots };
    if (only.intent.state !== "open") return { reason: UnmatchedReason.TargetAlreadyMatched };
    if (!this.everyOpeningBefore(only.intent, fill)) {
      return { reason: UnmatchedReason.TargetNotYetComplete };
    }
    if (quantity.eq(only.lot.shares) && quantity.eq(only.intent.openQuantity)) {
      return { intent: only.intent };
    }
    if (quantity.cmp(only.lot.shares) < 0) return { reason: UnmatchedReason.PartialClose };
    return { reason: UnmatchedReason.OverClose };
  }

  private isBlocked(fill: Fill): boolean {
    return this.blockedWholes.has(fill.id) || this.placed.has(fill.id);
  }

  private replaceIntent(previous: Intent, next: Intent): void {
    this.intents = this.intents.map((intent) => (intent === previous ? next : intent));
  }

  private markUnmatched(leg: AssignedLeg, reason: UnmatchedReason): void {
    if (this.placed.has(leg.id)) return;
    this.unmatched.push(new UnmatchedLeg(leg.fill, leg.partId, reason, leg.quantity));
  }
}

function unresolvedRow(
  declaration: { readonly id: string; readonly kind: DeclarationKind },
  legs: UnresolvedDeclaration["legs"],
  reason: UnresolvedDeclarationReason,
): UnresolvedDeclaration {
  return {
    declarationId: declaration.id,
    kind: declaration.kind,
    legs,
    reason,
  };
}

function expandParts(fill: Fill, sub: SubdivisionDeclaration): AssignedLeg[] {
  const fees = splitProRata(
    fill.fees,
    sub.parts.map((part) => part.quantity),
  );
  return sub.parts.map((part, index) => {
    const fee = fees[index];
    if (!fee) throw new DomainError("fee allocation missed a part");
    return AssignedLeg.part(fill, part.id, part.quantity, fee);
  });
}

function intentFromManual(legs: readonly AssignedLeg[], match: ManualMatchDeclaration): Intent {
  const first = legs[0];
  if (!first) throw new DomainError("a manual match needs a leg");
  const instrumentKey = first.fill.instrumentKey();
  if (legs.some((leg) => leg.fill.instrumentKey() !== instrumentKey)) {
    throw new DomainError("a match cannot mix instruments");
  }
  const opens: AssignedLeg[] = [];
  const closes: AssignedLeg[] = [];
  for (const leg of legs) {
    const role = leg.fill.role();
    if (role.kind === "open") opens.push(leg);
    else if (role.kind === "close" || role.kind === "outside-default") closes.push(leg);
    else throw new DomainError(`a manual match cannot place ${leg.id}`);
  }
  if (opens.length === 0) throw new DomainError("a manual match needs an opening leg");
  const opener = opens[0] ?? first;
  const opened = Intent.open({
    id: intentIdFrom(opens),
    type: typeOf(opener),
    instrument: first.fill.instrument,
    accountKey: first.fill.accountKey,
    opens,
  });
  const openShape = closes.length === 0;
  if (match.target.kind === "open-intent" || (match.target.kind === "campaign" && openShape)) {
    if (closes.length > 0) {
      throw new DomainError("an open-intent match cannot include closing legs");
    }
    return maybeJoin(opened, match);
  }
  if (closes.length === 0) {
    throw new DomainError("a closed-intent match needs a closing leg");
  }
  return maybeJoin(opened.closeWith(closes, CloseReason.ManualMatch), match);
}

function maybeJoin(intent: Intent, match: ManualMatchDeclaration): Intent {
  if (match.target.kind !== "campaign") return intent;
  return intent.joinCampaign(`campaign:${match.target.rollId}`, CampaignReason.Roll);
}

function typeOf(leg: AssignedLeg): IntentType {
  const role = leg.fill.role();
  if (role.kind === "open" || role.kind === "close") return role.intentType;
  if (leg.fill.instrument instanceof Stock) return IntentType.LongStock;
  if (leg.fill.side === "sell") return IntentType.ShortOption;
  return IntentType.LongOption;
}

function rowAs(list: UnmatchedLeg[], row: UnmatchedLeg, reason: UnmatchedReason): void {
  const index = list.indexOf(row);
  if (index < 0) return;
  list[index] = new UnmatchedLeg(row.fill, row.partId, reason, row.quantity);
}

function compareUnmatched(left: UnmatchedLeg, right: UnmatchedLeg): number {
  if (left.reason < right.reason) return -1;
  if (left.reason > right.reason) return 1;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function compareUnresolved(left: UnresolvedDeclaration, right: UnresolvedDeclaration): number {
  if (left.declarationId < right.declarationId) return -1;
  if (left.declarationId > right.declarationId) return 1;
  if (left.reason < right.reason) return -1;
  if (left.reason > right.reason) return 1;
  return 0;
}

function compareIntents(left: Intent, right: Intent): number {
  const byTime = left.openedAt.compare(right.openedAt);
  if (byTime !== 0) return byTime;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function sumRole(fill: Fill): IntentType | null {
  const role = fill.role();
  if (role.kind === "open" || role.kind === "close") return role.intentType;
  return null;
}

function isSumCandidate(reason: UnmatchedReason): boolean {
  return reason === UnmatchedReason.ScaleIn || isSumClose(reason);
}

/**
 * A scale-in counts toward the open quantity and the opening context only
 * when the intent it belongs to is one of `openAtClose`. That list is
 * `openIntentsAt` at the group's latest row, the group's close time.
 */
function scaleInCounts(
  row: UnmatchedLeg,
  intents: readonly Intent[],
  type: IntentType,
  openAtClose: readonly Intent[],
): boolean {
  const owner = scaleInOwner(row, intents, type);
  if (!owner) return false;
  return openAtClose.some((intent) => intent.id === owner.id);
}

/**
 * The intent a scale-in belongs to, or null when it cannot be attributed
 * without guessing. A null owner does not count.
 *
 * If the row is an opening leg of an intent (hand-built or auto), that
 * intent owns it. More than one such intent is ambiguous: return null and
 * do not pick. An owner of another account, contract, or type does not
 * belong to this group: return null and do not fall through to a different
 * intent.
 *
 * A row that is not a leg of any intent — the usual case, because scale-ins
 * are unmatched — belongs to the single intent of this account, contract,
 * and type that `openIntentsAt` reports at the row's own time. None means
 * it cannot be attributed. More than one is ambiguous. Either way return
 * null and do not pick.
 */
function scaleInOwner(
  row: UnmatchedLeg,
  intents: readonly Intent[],
  type: IntentType,
): Intent | null {
  const owners = intents.filter((intent) =>
    intent.openingLegs.some((leg) => leg.fill.id === row.fill.id && leg.partId === row.partId),
  );
  if (owners.length > 1) return null;
  const owned = owners[0];
  if (owned) {
    if (
      owned.accountKey !== row.fill.accountKey ||
      owned.instrument.key() !== row.fill.instrumentKey() ||
      owned.type !== type
    ) {
      return null;
    }
    return owned;
  }
  const openThen = openIntentsAt(
    intents,
    {
      accountKey: row.fill.accountKey,
      instrumentKey: row.fill.instrumentKey(),
      type,
    },
    row.fill,
  );
  if (openThen.length !== 1) return null;
  return openThen[0] ?? null;
}

/**
 * Close reasons that can join a sum. `ambiguous-close` stays in this set so
 * the row enters the candidate group, where the guard can see it and refuse
 * the sum before any row is counted. `close-with-no-open` is absent: that
 * row arrived when nothing of this type was open, so it is not close quantity.
 */
function isSumClose(reason: UnmatchedReason): boolean {
  return (
    reason === UnmatchedReason.PartialClose ||
    reason === UnmatchedReason.OverClose ||
    reason === UnmatchedReason.AmbiguousClose
  );
}

/**
 * A close row counts when an intent of `type` was open at that close's own
 * time (`openIntentsAt`) and the close is not earlier than `context`.
 * `context` is the earliest opening fill of the intents open at the group's
 * latest row, or of a scale-in whose intent is still open then. A tie
 * counts as not earlier.
 */
function sumCloseCounts(
  row: UnmatchedLeg,
  intents: readonly Intent[],
  type: IntentType,
  context: Fill | null,
): boolean {
  if (!isSumClose(row.reason) || context === null) return false;
  if (Fill.compare(row.fill, context) < 0) return false;
  return (
    openIntentsAt(
      intents,
      {
        accountKey: row.fill.accountKey,
        instrumentKey: row.fill.instrumentKey(),
        type,
      },
      row.fill,
    ).length > 0
  );
}

/**
 * Earliest opening fill of the quantity this group is summing. Not a second
 * open-at window: membership of `intents` already came from `openIntentsAt`.
 * `extraOpens` are scale-ins that still count, so a scale-in of an intent
 * already closed cannot pull this context earlier.
 */
function openingContext(intents: readonly Intent[], extraOpens: readonly UnmatchedLeg[]): Fill | null {
  let earliest: Fill | null = null;
  const consider = (fill: Fill): void => {
    if (earliest === null || Fill.compare(fill, earliest) < 0) earliest = fill;
  };
  for (const intent of intents) {
    for (const leg of intent.openingLegs) consider(leg.fill);
  }
  for (const row of extraOpens) consider(row.fill);
  return earliest;
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}
