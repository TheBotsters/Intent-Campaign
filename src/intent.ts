import { Contract } from "./contract.ts";
import { Decimal } from "./decimal.ts";
import { assertNever, DomainError } from "./domain-error.ts";
import { CalendarDate, Instant } from "./instant.ts";
import { FillOrigin } from "./fill.ts";
import { pacificDateOf } from "./pacific-time.ts";
import { IntentType } from "./intent-type.ts";
import { AssignedLeg } from "./leg.ts";
import { StockLot } from "./lot.ts";
import { Money } from "./money.ts";
import { Pnl } from "./pnl.ts";
import { Quote } from "./quote.ts";
import { CampaignReason, CloseReason, IntentStateName } from "./reasons.ts";
import { Stock, type Instrument } from "./stock.ts";

interface IntentState {
  readonly id: string;
  readonly intentType: IntentType;
  readonly instrument: Instrument;
  readonly accountKey: string;
  readonly state: IntentStateName;
  readonly openQuantity: Decimal;
  readonly remainingQuantity: Decimal;
  readonly opening: readonly AssignedLeg[];
  readonly closing: readonly AssignedLeg[];
  readonly pendingCloses: readonly AssignedLeg[];
  readonly closeReason: CloseReason | null;
  readonly campaignId: string | null;
  readonly campaignReason: CampaignReason | null;
  readonly flaggedMissingFill: boolean;
  readonly flaggedOpenPastExpiration: boolean;
  readonly openingCash: Money;
  readonly openingFees: Money;
  readonly accruedFees: Money;
  readonly realizedPnl: Pnl | null;
  readonly openedAt: Instant;
  readonly lots: readonly StockLot[];
}

/**
 * The default position. It opens on opening fills, holds the open count,
 * accepts closing fills on the same instrument and account, and books
 * realized P&L only when it closes. Fees stay accrued until then.
 * Long stock keeps specific lots; cost is never averaged.
 */
export abstract class Intent {
  protected readonly props: IntentState;

  constructor(props: IntentState) {
    this.props = props;
    this.assertInvariants();
  }

  static open(args: {
    id: string;
    type: IntentType;
    instrument: Instrument;
    accountKey: string;
    opens: readonly AssignedLeg[];
  }): Intent {
    if (args.opens.length === 0) {
      throw new DomainError("an intent needs an opening fill");
    }
    const accounts = new Set(args.opens.map((leg) => leg.fill.accountKey));
    if (accounts.size !== 1 || !accounts.has(args.accountKey)) {
      throw new DomainError("an intent cannot mix accounts");
    }
    const openQuantity = AssignedLeg.totalQuantity(args.opens);
    const openingCash = AssignedLeg.totalNotional(args.opens);
    const openingFees = AssignedLeg.totalFees(args.opens);
    const openedAt = earliest(args.opens);
    const lots =
      args.type === IntentType.LongStock
        ? args.opens.map((leg) => new StockLot(leg.fill, leg.quantity, leg.price))
        : [];
    const props: IntentState = {
      id: args.id,
      intentType: args.type,
      instrument: args.instrument,
      accountKey: args.accountKey,
      state: IntentStateName.Open,
      openQuantity,
      remainingQuantity: openQuantity,
      opening: args.opens,
      closing: [],
      pendingCloses: [],
      closeReason: null,
      campaignId: null,
      campaignReason: null,
      flaggedMissingFill: false,
      flaggedOpenPastExpiration: false,
      openingCash,
      openingFees,
      accruedFees: openingFees,
      realizedPnl: null,
      openedAt,
      lots,
    };
    return instantiate(props);
  }

  protected abstract recreate(props: IntentState): Intent;
  protected abstract gross(openCash: Money, closeOrMarkCash: Money): Money;

  get id(): string {
    return this.props.id;
  }
  get type(): IntentType {
    return this.props.intentType;
  }
  get instrument(): Instrument {
    return this.props.instrument;
  }
  get accountKey(): string {
    return this.props.accountKey;
  }
  get state(): IntentStateName {
    return this.props.state;
  }
  get openQuantity(): Decimal {
    return this.props.openQuantity;
  }
  get remainingQuantity(): Decimal {
    return this.props.remainingQuantity;
  }
  get closeReason(): CloseReason | null {
    return this.props.closeReason;
  }
  get campaignId(): string | null {
    return this.props.campaignId;
  }
  get campaignReason(): CampaignReason | null {
    return this.props.campaignReason;
  }
  get flaggedMissingFill(): boolean {
    return this.props.flaggedMissingFill;
  }
  get flaggedOpenPastExpiration(): boolean {
    return this.props.flaggedOpenPastExpiration;
  }
  get accruedFees(): Money {
    return this.props.accruedFees;
  }
  get realizedPnl(): Pnl | null {
    return this.props.realizedPnl;
  }
  get openedAt(): Instant {
    return this.props.openedAt;
  }
  get openingLegs(): readonly AssignedLeg[] {
    return this.props.opening;
  }
  get closingLegs(): readonly AssignedLeg[] {
    return this.props.closing;
  }
  get pendingCloses(): readonly AssignedLeg[] {
    return this.props.pendingCloses;
  }
  get lots(): readonly StockLot[] {
    return this.props.lots;
  }

  containsFill(fillId: string): boolean {
    return this.legs().some((leg) => leg.fill.id === fillId);
  }

  containsLeg(fillId: string, partId: string | null): boolean {
    return this.legs().some((leg) => leg.fill.id === fillId && leg.partId === partId);
  }

  containsOrder(orderId: string): boolean {
    return this.legs().some((leg) => leg.fill.orderId === orderId);
  }

  private legs(): AssignedLeg[] {
    return [...this.props.opening, ...this.props.closing, ...this.props.pendingCloses];
  }

  /**
   * Close on a full count match. Short P&L = opening cash − closing cash − fees.
   * Long P&L = closing cash − opening cash − fees. Cash is price × qty × multiplier.
   */
  closeWith(closes: readonly AssignedLeg[], reason: CloseReason): Intent {
    if (this.props.state !== IntentStateName.Open) {
      throw new DomainError(`intent ${this.id} is already closed`);
    }
    if (closes.length === 0) {
      throw new DomainError(`intent ${this.id} needs a closing fill`);
    }
    const closeQty = AssignedLeg.totalQuantity(closes);
    if (!closeQty.eq(this.props.openQuantity)) {
      throw new DomainError(`intent ${this.id} close quantity does not match the open count`);
    }
    const closeCash = AssignedLeg.totalNotional(closes);
    const closingFees = AssignedLeg.totalFees(closes);
    const gross = this.gross(this.props.openingCash, closeCash);
    const fees = this.props.openingFees.add(closingFees);
    return this.recreate({
      ...this.props,
      state: IntentStateName.Closed,
      remainingQuantity: Decimal.zero(),
      closing: closes,
      pendingCloses: [],
      closeReason: reason,
      accruedFees: fees,
      realizedPnl: Pnl.fromGrossAndFees(gross, fees),
      lots: [],
    });
  }

  joinCampaign(campaignId: string, reason: CampaignReason): Intent {
    if (this.props.campaignId !== null && this.props.campaignId !== campaignId) {
      throw new DomainError(
        `intent ${this.id} is already in campaign ${this.props.campaignId}`,
      );
    }
    return this.recreate({
      ...this.props,
      campaignId,
      campaignReason: reason,
    });
  }

  flagMissingFill(): Intent {
    if (this.props.flaggedMissingFill) return this;
    return this.recreate({ ...this.props, flaggedMissingFill: true });
  }

  flagOpenPastExpiration(): Intent {
    if (this.props.flaggedOpenPastExpiration) return this;
    return this.recreate({ ...this.props, flaggedOpenPastExpiration: true });
  }

  /**
   * A fill is missing from the tape. Stay open, do not book P&L, and flag.
   * Closing fills we have stay on the intent so the flag is scoped to it.
   */
  holdForMissingTape(): Intent {
    const held = this.props.closing.length > 0 ? this.props.closing : this.props.pendingCloses;
    return this.recreate({
      ...this.props,
      state: IntentStateName.Open,
      remainingQuantity: this.props.openQuantity,
      closing: [],
      pendingCloses: held,
      closeReason: null,
      accruedFees: this.props.openingFees,
      realizedPnl: null,
      flaggedMissingFill: true,
      lots: this.props.intentType === IntentType.LongStock
        ? this.props.opening.map((leg) => new StockLot(leg.fill, leg.quantity, leg.price))
        : this.props.lots,
    });
  }

  /**
   * The Pacific date this intent closed on: the date of its last closing
   * fill. An expiration or assignment fill that Schwab posts on, or up to 4
   * days after, the option's expiration date is dated to the expiration
   * date (TradeBridge's rule), so a Friday expiry posted Monday lands on
   * Friday. Null while open.
   */
  closedOn(): CalendarDate | null {
    if (this.props.state === IntentStateName.Closed) {
      let last: AssignedLeg | null = null;
      for (const leg of this.props.closing) {
        if (last === null || leg.fill.time.compare(last.fill.time) > 0) last = leg;
      }
      if (last === null) return null;
      const posted = pacificDateOf(last.fill.time.epochNumber);
      const instrument = this.props.instrument;
      const settlementRow =
        last.fill.origin === FillOrigin.Expiration || last.fill.origin === FillOrigin.Assignment;
      if (settlementRow && instrument instanceof Contract) {
        const lag = instrument.expiration.daysUntil(posted);
        if (lag >= 0 && lag <= EXPIRATION_POSTING_DAYS) return instrument.expiration;
      }
      return posted;
    }
    return null;
  }

  /** The Pacific date of the first opening fill. */
  openedOn(): CalendarDate {
    return pacificDateOf(this.props.openedAt.epochNumber);
  }

  /** The underlying symbol, without a leading "$" (SPXW and SPX options both say SPX). */
  underlying(): string {
    const instrument = this.props.instrument;
    if (instrument instanceof Contract) return instrument.underlying.replace(/^\$/, "");
    return instrument.symbol;
  }

  bucket(): "option" | "stock" {
    return this.props.instrument instanceof Contract ? "option" : "stock";
  }

  /**
   * Opening cash of an option intent, signed as cash: a short's credit is
   * positive, a long's debit negative. Gross (no fees). Null for stock.
   */
  premiumOpened(): Money | null {
    if (!(this.props.instrument instanceof Contract)) return null;
    return this.props.intentType === IntentType.ShortOption
      ? this.props.openingCash
      : this.props.openingCash.neg();
  }

  /** Whole days from the open date to the close date, or to `asOf` while open. */
  heldFor(asOf: CalendarDate): number {
    const end = this.closedOn() ?? asOf;
    return this.openedOn().daysUntil(end);
  }

  /** Opening cash (price × quantity × multiplier), gross. */
  get openingCash(): Money {
    return this.props.openingCash;
  }

  /**
   * What realized P&L would be if the remaining quantity settled at
   * `price` per unit, with only the fees already accrued. Used by the
   * settlement presumption; it never closes the intent and never makes a Fill.
   */
  pnlIfSettledAt(price: Money): Pnl {
    const cash = price.extended(this.props.remainingQuantity, multiplierOf(this.props.instrument));
    const gross = this.gross(this.basis(), cash);
    return Pnl.fromGrossAndFees(gross, this.props.accruedFees);
  }

  /**
   * Unrealized mark at the quote's mid, for the remaining quantity.
   * Null when the intent is closed or the quote is missing.
   * Accrued fees are not subtracted: they are not realized yet.
   */
  mark(quote: Quote | null): Money | null {
    if (this.props.state !== IntentStateName.Open) return null;
    if (quote === null) return null;
    if (quote.instrumentKey !== this.props.instrument.key()) {
      throw new DomainError(
        `quote ${quote.instrumentKey} does not match ${this.props.instrument.key()}`,
      );
    }
    const basis = this.basis();
    const midCash = quote.mid().extended(
      this.props.remainingQuantity,
      multiplierOf(this.props.instrument),
    );
    return this.gross(basis, midCash);
  }

  private basis(): Money {
    if (this.props.lots.length > 0) {
      const currency = this.props.openingCash.currency;
      return this.props.lots.reduce((sum, lot) => sum.add(lot.cost()), Money.zero(currency));
    }
    return this.props.openingCash;
  }

  private assertInvariants(): void {
    const optionType =
      this.props.intentType === IntentType.ShortOption ||
      this.props.intentType === IntentType.LongOption;
    if (optionType && !(this.props.instrument instanceof Contract)) {
      throw new DomainError(`intent ${this.props.id} option type needs a contract`);
    }
    if (this.props.intentType === IntentType.LongStock && !(this.props.instrument instanceof Stock)) {
      throw new DomainError(`intent ${this.props.id} stock type needs a stock`);
    }
    if (this.props.opening.length === 0) {
      throw new DomainError(`intent ${this.props.id} has no opening fill`);
    }
    const campaignPair =
      (this.props.campaignId === null) === (this.props.campaignReason === null);
    if (!campaignPair) {
      throw new DomainError(`intent ${this.props.id} campaign id and reason disagree`);
    }
    if (this.props.state === IntentStateName.Open) {
      if (!this.props.remainingQuantity.isPositive()) {
        throw new DomainError(`open intent ${this.props.id} has no remaining quantity`);
      }
      if (this.props.realizedPnl !== null || this.props.closeReason !== null) {
        throw new DomainError(`open intent ${this.props.id} has realized P&L`);
      }
      return;
    }
    if (!this.props.remainingQuantity.isZero() || this.props.realizedPnl === null || this.props.closeReason === null) {
      throw new DomainError(`closed intent ${this.props.id} is incomplete`);
    }
  }
}

export class ShortOptionIntent extends Intent {
  protected recreate(props: IntentState): Intent {
    return new ShortOptionIntent(props);
  }
  protected gross(openCash: Money, closeOrMarkCash: Money): Money {
    return openCash.sub(closeOrMarkCash);
  }
}

export class LongOptionIntent extends Intent {
  protected recreate(props: IntentState): Intent {
    return new LongOptionIntent(props);
  }
  protected gross(openCash: Money, closeOrMarkCash: Money): Money {
    return closeOrMarkCash.sub(openCash);
  }
}

export class LongStockIntent extends Intent {
  protected recreate(props: IntentState): Intent {
    return new LongStockIntent(props);
  }
  protected gross(openCash: Money, closeOrMarkCash: Money): Money {
    return closeOrMarkCash.sub(openCash);
  }
}

/** An expiration or assignment row posted this many days after expiry still dates to the expiration. */
export const EXPIRATION_POSTING_DAYS = 4;

function instantiate(props: IntentState): Intent {
  switch (props.intentType) {
    case IntentType.ShortOption:
      return new ShortOptionIntent(props);
    case IntentType.LongOption:
      return new LongOptionIntent(props);
    case IntentType.LongStock:
      return new LongStockIntent(props);
    default:
      return assertNever(props.intentType, "intent type");
  }
}

function earliest(legs: readonly AssignedLeg[]): Instant {
  const first = legs[0];
  if (!first) throw new DomainError("no fills");
  return legs.reduce(
    (min, leg) => (leg.fill.time.compare(min) < 0 ? leg.fill.time : min),
    first.fill.time,
  );
}

function multiplierOf(instrument: Instrument): bigint {
  return instrument instanceof Contract ? instrument.multiplier : 1n;
}

export function intentIdFrom(opens: readonly AssignedLeg[]): string {
  return intentIdFromLegIds(opens.map((leg) => leg.id));
}

/** Same id `intentIdFrom` builds, from leg keys (`fillId` or `fillId#partId`). */
export function intentIdFromLegIds(ids: readonly string[]): string {
  return `intent:${[...ids].sort().join("+")}`;
}
