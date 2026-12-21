/**
 * The mail a customer gets on the call that used the last of the day's allowance.
 *
 * It is one of the two in-product notices that also go by email (issue #138),
 * because it is a wall: from this call on every call is refused until the pool
 * resets, and a person who is not watching the assistant's output learns that
 * from a failure at the worst moment. The softer thresholds (50, 75 and 90%)
 * stay in the tool result and never mail.
 *
 * It is a `service` message. The customer's own use caused it, and it reports a
 * fact about their account rather than offering anything, so it carries no
 * unsubscribe link, no footer and no invitation to reply. It makes no offer: the
 * remedy is that the allowance resets, and that is all it says.
 *
 * One var: `resetAt`, the instant the pool refills, exactly as the charge
 * returned it. It is passed through and never recomputed here, so this message
 * and the sentence in the tool result cannot name two different moments, and the
 * template reads no clock.
 */

import { compose, type RenderedMail } from './shared';

export interface AllowanceSpentVars {
  /** When calls are accepted again, as `UsageAllowed.resetAt` states it. */
  resetAt: string;
}

export const allowanceSpent = {
  /** A fact about the customer's own account, caused by their own use. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. */
  vars: ['resetAt'] as const,

  render(vars: AllowanceSpentVars): RenderedMail {
    if (typeof vars.resetAt !== 'string' || vars.resetAt.trim() === '') {
      throw new Error('allowance-spent: resetAt must be a non-empty string');
    }
    return compose('Your Eisora allowance for today is used up', [
      `Your assistant has used the last of today’s Eisora allowance. Until ${vars.resetAt}, its calls to your library will be refused.`,
      'Nothing is wrong with your account or your Zotero key, and there is nothing you need to do. The allowance refills on its own, and your assistant can carry on from there.',
    ]);
  },
};
