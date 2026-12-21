/**
 * The mail a customer gets when a donor boost is down to its last day.
 *
 * It is one of the two in-product notices that also go by email (issue #138),
 * because it is a deadline: after it the limits drop back to the base rate, and
 * someone who has been working at the boosted rate would meet the lower one as a
 * refusal. The week and three-day reminders stay in the tool result and never
 * mail.
 *
 * It is a `service` message: it reports a fact about a donation the customer
 * made, so it carries no unsubscribe link, no footer and no invitation to reply.
 * It does not ask for another donation. A reminder that ends in a request is an
 * advertisement, and this product has none to send.
 *
 * One var: `endsOn`, the UTC calendar date the boost ends, in the form the
 * in-product sentence already prints (`2026-12-26`). The date is the fact, so
 * the message states it once and invents no countdown beside it; the template
 * reads no clock.
 */

import { compose, type RenderedMail } from './shared';

export interface BoostEndingVars {
  /** The UTC date the boost ends: `2026-12-26`. */
  endsOn: string;
}

export const boostEnding = {
  /** A fact about the customer's own donation. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. */
  vars: ['endsOn'] as const,

  render(vars: BoostEndingVars): RenderedMail {
    if (typeof vars.endsOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(vars.endsOn)) {
      throw new Error('boost-ending: endsOn must be a YYYY-MM-DD date');
    }
    return compose('Your Eisora donor boost is ending', [
      `Your donor boost ends on ${vars.endsOn} (UTC). After that, your limits return to the base rate.`,
      'Nothing needs doing, and your Zotero key and access tokens are not affected. Thank you for supporting Eisora.',
    ]);
  },
};
