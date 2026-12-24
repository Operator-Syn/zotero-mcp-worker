/**
 * The mail that carries a donation code to the donor who paid on Ko-fi (issue #278).
 *
 * A Ko-fi payment has no field that names an account, so the Worker mints a redeem code and this message
 * is how it reaches the person who paid. It is a `service` message: it answers the donor's own payment, so
 * it carries no unsubscribe link, no footer and no offer, and the recipient need not have an account.
 *
 * The code is the one secret that ever travels in a mail. It rides `compose`'s slip, the line a reader
 * copies, and it is in no subject, no log row and no other var. It reads no clock and no policy: the
 * length of the boost is `BOOST_DURATION_DAYS`, imported, never typed, and the multiplier is the word
 * "doubled" that `BOOST_MULTIPLIER` makes true (`tests/kofi-webhook.test.ts` pins the two together).
 */

import { BOOST_DURATION_DAYS } from '@zmcp/core';
import { RECEIPT_REPLY_ADDRESS } from './receipt';
import { compose, type RenderedMail } from './shared';

export interface DonationCodeVars {
  /** The code as shown, grouped by four: `XXXX-XXXX-...`. */
  code: string;
  /** The donation's money string as Ko-fi wrote it: `5.00`. */
  amount: string;
  /** The currency code of the donation: `USD`. */
  currency: string;
}

export const donationCode = {
  /** The donor's own payment caused it. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. */
  vars: ['code', 'amount', 'currency'] as const,

  render(vars: DonationCodeVars): RenderedMail {
    if (typeof vars.code !== 'string' || !/^[A-Za-z0-9-]+$/.test(vars.code)) {
      throw new Error('donation-code: code must be non-empty and hold only letters, digits and hyphens');
    }
    if (typeof vars.amount !== 'string' || !/^\d+(\.\d{1,2})?$/.test(vars.amount)) {
      throw new Error('donation-code: amount must be a plain decimal with at most two fractional digits');
    }
    if (typeof vars.currency !== 'string' || !/^[A-Z]{3}$/.test(vars.currency)) {
      throw new Error('donation-code: currency must be a three-letter code');
    }

    return compose(
      'Your Eisora donation code',
      [
        `Thank you for your donation of ${vars.amount} ${vars.currency}. Your donation code is the last line of this message.`,
        `The code buys ${BOOST_DURATION_DAYS} days of a doubled allowance on your Eisora account. It can be used once, by one account.`,
        'To use it, sign in to the dashboard, open the Payments page and type or paste the code into the code field.',
        {
          text: `If anything about this message looks wrong, write to ${RECEIPT_REPLY_ADDRESS} and we will look at it.`,
          marked: true,
        },
      ],
      vars.code,
    );
  },
};
