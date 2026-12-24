/**
 * The receipt a donor gets when their donation has been paid and the boost granted (issue #137).
 *
 * PayPal invoices the donor and sends its own receipt; this is Eisora's own, and it says what PayPal's
 * cannot: what the donation bought here. It states the amount, the currency and the invoice id, the instant
 * the boost ends and the limits while it is live, and where to write if any of it looks wrong.
 *
 * It is a `service` message: it reports a fact about a payment the customer made, so it carries no
 * unsubscribe link, no footer and no offer. It asks for no further donation.
 *
 * It reads no clock and no policy. Every figure arrives as a var, because the caller already holds the
 * verified event (`amount`, `invoiceId`), the stored invoice row (`currency`) and the tenant's boost
 * (`endsOn`, and the limits from `effectiveLimits`). A template that computed the limits would be a
 * second place the doubling is written; one that typed them would be a promise waiting to disagree with
 * the first. `endsOn` is spelled by the caller, and the template refuses the machine form, the same rule
 * `boost-ending` keeps.
 */

import { compose, type RenderedMail } from './shared';

/**
 * Where a donor writes when the amount or the dates look wrong: the first address on the landing page's
 * contact list (`CONTACT_EMAILS[0]` in `apps/landing/src/content/legal.ts`).
 *
 * It is a copy because this Worker imports nothing from `apps/landing`. A copy drifts unless something
 * reads both, so `apps/dashboard/tests/jsdom/receipt-copy.test.ts` does. The address is named in the
 * sentence only: the message sets no reply-to header, so no mail client can send the answer anywhere else.
 */
export const RECEIPT_REPLY_ADDRESS = 'operator.synaciel@gmail.com';

export interface ReceiptVars {
  /** PayPal's decimal string as delivered: `10.00`. */
  amount: string;
  /** The currency code of the invoice: `USD`. */
  currency: string;
  /** PayPal's id for the invoice, the reference to quote. */
  invoiceId: string;
  /** The instant the boost ends, in words: `23 January 2027 at 09:00 UTC`. */
  endsOn: string;
  /** Requests a day while the boost is live. */
  dailyCap: number;
  /** The pacing burst while the boost is live. */
  rateBurst: number;
  /** The pacing refill, per second, while the boost is live. */
  rateRefillPerSecond: number;
}

/** `20000` as `20,000`, the same everywhere: a regex, not a locale. */
function grouped(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export const receipt = {
  /** A fact about the customer's own payment. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. */
  vars: ['amount', 'currency', 'invoiceId', 'endsOn', 'dailyCap', 'rateBurst', 'rateRefillPerSecond'] as const,

  render(vars: ReceiptVars): RenderedMail {
    if (typeof vars.amount !== 'string' || !/^\d+(\.\d{1,2})?$/.test(vars.amount)) {
      throw new Error('receipt: amount must be a plain decimal with at most two fractional digits');
    }
    if (typeof vars.currency !== 'string' || !/^[A-Z]{3}$/.test(vars.currency)) {
      throw new Error('receipt: currency must be a three-letter code');
    }
    if (typeof vars.invoiceId !== 'string' || vars.invoiceId.trim() === '') {
      throw new Error('receipt: invoiceId must be a non-empty string');
    }
    if (typeof vars.endsOn !== 'string' || vars.endsOn.trim() === '') {
      throw new Error('receipt: endsOn must be a non-empty string');
    }
    // A bare date or an ISO timestamp is the machine form; a letter spells the month.
    if (/^\d{4}-\d{2}-\d{2}/.test(vars.endsOn.trim())) {
      throw new Error('receipt: endsOn must be words, not a machine date');
    }
    for (const name of ['dailyCap', 'rateBurst', 'rateRefillPerSecond'] as const) {
      if (!isPositiveInteger(vars[name])) throw new Error(`receipt: ${name} must be a positive whole number`);
    }

    return compose(
      'Your Eisora donation receipt',
      [
        `Thank you for your donation of ${vars.amount} ${vars.currency}. This is Eisora's receipt for it; the invoice id is below, and it is the reference to quote if you write to us.`,
        `Your donor boost is live and ends on ${vars.endsOn}. While it is live you can make up to ${grouped(vars.dailyCap)} requests a day, and requests are paced at a burst of ${grouped(vars.rateBurst)} refilling at ${grouped(vars.rateRefillPerSecond)} per second. After that, your limits return to the base rate.`,
        {
          text: `If the amount or the dates look wrong, write to ${RECEIPT_REPLY_ADDRESS} and we will look at it.`,
          marked: true,
        },
      ],
      vars.invoiceId,
    );
  },
};
