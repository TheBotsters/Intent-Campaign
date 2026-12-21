import assert from "node:assert/strict";
import {
  AssignedLeg,
  BookSnapshot,
  Decimal,
  Fill,
  IntentType,
  Money,
  Order,
  Pnl,
  openIntentsAt,
  PositionBook,
  splitProRata,
  SubdivisionDeclaration,
  UnmatchedLeg,
  UnmatchedReason,
  type Intent,
} from "../src/index.ts";
import { flattenFills, type TradeBatch } from "./fixtures.ts";

export type BookRow = Fill | TradeBatch | readonly Fill[];

export function bookFrom(
  rows: readonly BookRow[],
  orders: readonly Order[] = [],
): PositionBook {
  const book = new PositionBook();
  for (const fill of flattenFills(rows)) book.addFill(fill);
  for (const order of orders) book.addOrder(order);
  return book;
}

export function assertMoney(actual: Money, expected: string, currency = "USD"): void {
  assert.equal(actual.toString(), Money.parse(expected, currency).toString());
}

export function onlyUnmatched(snapshot: BookSnapshot, reason: UnmatchedReason): UnmatchedLeg {
  const found = snapshot.unmatchedOf(reason);
  assert.equal(
    found.length,
    1,
    `expected one ${reason}, saw ${snapshot.unmatched.map((row) => row.reason).join(", ")}`,
  );
  const row = found[0];
  if (!row) throw new Error("missing unmatched leg");
  return row;
}

export function noUnmatched(snapshot: BookSnapshot, reason: UnmatchedReason): void {
  assert.equal(snapshot.unmatchedOf(reason).length, 0, `did not expect ${reason}`);
}

export function fillId(activityId: number, itemIndex = 0): string {
  return `${String(activityId)}:${String(itemIndex)}`;
}

/**
 * Every fill or subdivision-part quantity appears in exactly one place —
 * one intent leg list or the unmatched list — and the quantities add up
 * to the tape. A subdivided fill is counted by its parts only. A rule-4
 * stock close still carries the stock fill as a closing leg, so that fill
 * is counted there and not a second time.
 */
export function assertQuantityConserved(
  fills: readonly Fill[],
  snapshot: BookSnapshot,
  subdivisions: readonly SubdivisionDeclaration[] = [],
): void {
  const seen = new Map<string, string>();
  const quantityOf = new Map<string, Decimal>();
  const claim = (key: string, quantity: Decimal, where: string): void => {
    const previous = seen.get(key);
    assert.equal(
      previous,
      undefined,
      `${key} appears in ${previous ?? ""} and ${where}`,
    );
    seen.set(key, where);
    quantityOf.set(key, quantity);
  };
  for (const intent of snapshot.intents) {
    for (const leg of [...intent.openingLegs, ...intent.closingLegs, ...intent.pendingCloses]) {
      claim(leg.id, leg.quantity, `intent ${intent.id}`);
    }
  }
  for (const row of snapshot.unmatched) {
    claim(row.id, row.quantity, `unmatched ${row.reason}`);
  }
  for (const fill of fills) {
    const whole = quantityOf.get(fill.id);
    const partKeys = [...quantityOf.keys()].filter((key) => key.startsWith(`${fill.id}#`));
    if (whole) {
      assert.equal(partKeys.length, 0, `subdivided fill ${fill.id} was used whole`);
      assert.equal(whole.eq(fill.quantity), true, `fill ${fill.id} quantity is not conserved`);
      continue;
    }
    assert.ok(partKeys.length > 0, `fill ${fill.id} is missing from intents and unmatched`);
    let sum = Decimal.zero();
    for (const key of partKeys) {
      const quantity = quantityOf.get(key);
      assert.ok(quantity, `part ${key} is missing from intents and unmatched`);
      sum = sum.add(quantity);
    }
    assert.equal(sum.eq(fill.quantity), true, `fill ${fill.id} parts do not conserve quantity`);
    const sub = subdivisions.find((row) => row.fillId === fill.id);
    if (sub && sub.partQuantity().eq(fill.quantity)) {
      for (const part of sub.parts) {
        const key = `${fill.id}#${part.id}`;
        const quantity = quantityOf.get(key);
        assert.ok(quantity, `part ${key} is missing from intents and unmatched`);
        assert.equal(quantity.eq(part.quantity), true, `part ${key} quantity drifted`);
      }
    }
  }
}

export function assertNoMixedAccounts(snapshot: BookSnapshot): void {
  for (const intent of snapshot.intents) {
    const legs = intentLegs(intent);
    for (const leg of legs) {
      assert.equal(
        leg.fill.accountKey,
        intent.accountKey,
        `intent ${intent.id} mixes accounts`,
      );
      assert.equal(
        leg.fill.instrumentKey(),
        intent.instrument.key(),
        `intent ${intent.id} mixes instruments`,
      );
    }
  }
}

export function assertFeesConserved(
  fills: readonly Fill[],
  snapshot: BookSnapshot,
  subdivisions: readonly SubdivisionDeclaration[],
): void {
  const feesOf = new Map<string, Money>();
  const add = (fillId: string, fees: Money): void => {
    const previous = feesOf.get(fillId);
    feesOf.set(fillId, previous ? previous.add(fees) : fees);
  };
  for (const intent of snapshot.intents) {
    for (const leg of intentLegs(intent)) {
      add(leg.fill.id, leg.fees);
    }
  }
  const byFill = new Map(
    subdivisions
      .filter((row) => {
        const fill = fills.find((item) => item.id === row.fillId);
        return fill !== undefined && row.partQuantity().eq(fill.quantity);
      })
      .map((row) => [row.fillId, row]),
  );
  for (const row of snapshot.unmatched) {
    if (row.partId === null) {
      add(row.fillId, row.fill.fees);
      continue;
    }
    const sub = byFill.get(row.fillId);
    assert.ok(sub, `unmatched part ${row.id} has no subdivision for fees`);
    const allocated = splitProRata(
      row.fill.fees,
      sub.parts.map((part) => part.quantity),
    );
    const index = sub.parts.findIndex((part) => part.id === row.partId);
    const fee = allocated[index];
    assert.ok(fee, `no fee for unmatched part ${row.id}`);
    add(row.fillId, fee);
  }
  for (const fill of fills) {
    const fees = feesOf.get(fill.id);
    assert.ok(fees, `fill ${fill.id} fees are missing`);
    assert.equal(
      fees.toString(),
      fill.fees.toString(),
      `fill ${fill.id} fees are not conserved`,
    );
  }
}

export function assertClosedIntentEconomics(snapshot: BookSnapshot): void {
  for (const intent of snapshot.intents) {
    if (intent.state !== "closed") continue;
    const openQty = AssignedLeg.totalQuantity(intent.openingLegs);
    const closeQty = AssignedLeg.totalQuantity(intent.closingLegs);
    assert.equal(
      openQty.eq(closeQty),
      true,
      `closed intent ${intent.id} open and closing quantity differ`,
    );
    assert.equal(
      openQty.eq(intent.openQuantity),
      true,
      `closed intent ${intent.id} open quantity drifted`,
    );
    const openCash = AssignedLeg.totalNotional(intent.openingLegs);
    const closeCash = AssignedLeg.totalNotional(intent.closingLegs);
    const fees = AssignedLeg.totalFees(intent.openingLegs).add(
      AssignedLeg.totalFees(intent.closingLegs),
    );
    const gross =
      intent.type === IntentType.ShortOption ? openCash.sub(closeCash) : closeCash.sub(openCash);
    const pnl = Pnl.fromGrossAndFees(gross, fees);
    assert.ok(intent.realizedPnl, `closed intent ${intent.id} has no P&L`);
    assert.equal(intent.realizedPnl.gross.toString(), pnl.gross.toString());
    assert.equal(intent.realizedPnl.fees.toString(), pnl.fees.toString());
    assert.equal(intent.realizedPnl.net.toString(), pnl.net.toString());
  }
}

export function assertCampaignMembership(snapshot: BookSnapshot): void {
  for (const campaign of snapshot.campaigns) {
    for (const member of campaign.members) {
      assert.equal(
        member.campaignId,
        campaign.id,
        `campaign ${campaign.id} member ${member.id} does not claim it`,
      );
    }
  }
  for (const intent of snapshot.intents) {
    if (intent.campaignId === null) continue;
    const campaign = snapshot.campaigns.find((row) => row.id === intent.campaignId);
    assert.ok(campaign, `intent ${intent.id} claims missing campaign ${intent.campaignId}`);
    assert.equal(
      campaign.members.some((member) => member.id === intent.id),
      true,
      `intent ${intent.id} is not a member of ${intent.campaignId}`,
    );
  }
}

export function assertBookInvariants(
  fills: readonly Fill[],
  snapshot: BookSnapshot,
  subdivisions: readonly SubdivisionDeclaration[],
): void {
  assertQuantityConserved(fills, snapshot, subdivisions);
  assertFeesConserved(fills, snapshot, subdivisions);
  assertNoMixedAccounts(snapshot);
  assertClosedIntentEconomics(snapshot);
  assertCampaignMembership(snapshot);
  assertNoAmbiguousFullMatch(snapshot);
}

/**
 * An auto-match close (`full-match`) is only allowed when exactly one
 * same-type intent was open at the closing fill, and every opening leg of
 * the closed intent is strictly before that fill. The open-at count uses
 * `openIntentsAt`. The "every opening leg is before" check is written from
 * the legs themselves and does not re-implement the window.
 */
export function assertNoAmbiguousFullMatch(snapshot: BookSnapshot): void {
  for (const intent of snapshot.intents) {
    if (intent.closeReason !== "full-match") continue;
    for (const close of intent.closingLegs) {
      const fill = close.fill;
      for (const opening of intent.openingLegs) {
        assert.ok(
          Fill.compare(opening.fill, fill) < 0,
          `full-match on ${intent.id} has opening leg ${opening.id} that is not before fill ${fill.id}`,
        );
      }
      const openAt = openIntentsAt(
        snapshot.intents,
        {
          accountKey: fill.accountKey,
          instrumentKey: fill.instrumentKey(),
          type: intent.type,
        },
        fill,
      );
      assert.equal(
        openAt.length,
        1,
        `full-match on ${intent.id} while ${String(openAt.length)} ${intent.type} intents were open at fill ${fill.id}`,
      );
      assert.equal(
        openAt[0]?.id,
        intent.id,
        `full-match on ${intent.id} is not the intent openIntentsAt names at fill ${fill.id}`,
      );
    }
  }
}

function intentLegs(intent: Intent): AssignedLeg[] {
  return [...intent.openingLegs, ...intent.closingLegs, ...intent.pendingCloses];
}
