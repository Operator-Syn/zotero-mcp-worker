/**
 * The mail a customer gets when the privacy policy or the terms change.
 *
 * It exists because a policy that changes silently is a policy nobody agreed to:
 * the pages carry the date they last changed, and this is the message that makes
 * the date reach the person it binds. It is a `service` message — an obligation
 * the product owes, not a promotion — so it carries no unsubscribe link, no
 * footer and no invitation to reply.
 *
 * It takes two vars and neither is free text from a customer: `changedOn` is the
 * day the text changed, in the words the pages print, and `pages` names what
 * changed ("privacy policy", "terms of service", or both joined). The address of
 * the document is the `code` argument, so it lands on the slip in a monospaced
 * face instead of inside a sentence.
 *
 * One rule for whoever edits this next: a change-notice that describes the change
 * describes what the code now does, in the same words the page uses. If the two
 * disagree, the page is the document and this mail is the lie.
 */

import { compose, type RenderedMail } from './shared';

export type PolicyUpdatedVars = {
  /** The day the text changed, as the pages print it: "21 December 2026". */
  changedOn: string;
  /** What changed, in the pages' own names: "privacy policy" or "terms of service". */
  pages: string;
};

export const policyUpdated = {
  /** An obligation the product owes the customer. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. */
  vars: ['changedOn', 'pages'] as const,

  render(vars: PolicyUpdatedVars): RenderedMail {
    return compose(
      `Eisora's ${vars.pages} says something new`,
      [
        `Eisora's ${vars.pages} changed on ${vars.changedOn}. Nothing about how your library is reached has changed: the same key, the same tools, the same limits.`,
        'What changed is what Eisora writes down when a request fails. It now records which part failed and what the other service answered, so that when you write to us we can look it up instead of guessing. That record holds the kind of failure and the answer it gave; it never holds your Zotero key.',
        {
          text: 'Nothing here needs doing. If you would rather not continue, disconnect your key in the dashboard, or write to us to have your account record deleted.',
          marked: true,
        },
        'The full text is on the slip below, with the day it last changed at the top.',
      ],
      'https://eisora.syn-forge.com/privacy',
    );
  },
};
