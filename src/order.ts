import { Decimal } from "./decimal.ts";

/**
 * A broker ticket as supplied by the caller. This core reads orders; it never
 * creates, changes, previews, or cancels one. This type has no method that
 * would do so. Order status is stored and is not used for matching
 * (section 6.6). The only order fact matching consults is the filled
 * quantity the caller says the broker reported, and only to flag a shortfall.
 */
export class Order {
  readonly id: string;
  readonly status: string;
  readonly reportedFilledQuantity: Decimal | null;
  readonly instrumentKey: string | null;

  constructor(
    id: string,
    status: string,
    reportedFilledQuantity: Decimal | null,
    instrumentKey: string | null,
  ) {
    this.id = id;
    this.status = status;
    this.reportedFilledQuantity = reportedFilledQuantity;
    this.instrumentKey = instrumentKey;
  }

  /**
   * How much filled quantity the broker reported that we have no fill for.
   * Null when the broker did not report a quantity, or when the fills we
   * have already cover it.
   *
   * TODO(design): when the tape has more quantity than the order reports,
   * the extra fills still match. We do not drop them and we do not flag.
   */
  shortfall(have: Decimal): Decimal | null {
    if (this.reportedFilledQuantity === null) return null;
    if (have.cmp(this.reportedFilledQuantity) >= 0) return null;
    return this.reportedFilledQuantity.sub(have);
  }
}
