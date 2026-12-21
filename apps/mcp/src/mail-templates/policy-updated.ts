/**
 * The notice that Eisora's legal pages changed.
 *
 * It exists because a policy that changes silently is a policy nobody agreed to:
 * the pages carry the date they last changed, and this is the message that makes
 * the date reach the person it binds. It is a `service` message — an obligation
 * the product owes, not a promotion — so it carries no unsubscribe link, no
 * footer and no invitation to reply.
 *
 * **It names both pages every time, whichever one moved.** One message covers the
 * privacy policy and the terms together, so a customer never has to work out which
 * of two mails matters, and there is one place a reader looks. The body says the
 * one that changed carries the date at its top, which is true whether one page
 * moved or both did — so the message never has to guess and never states something
 * false about the page that did not move.
 *
 * **It does not describe the change, on purpose.** A hand-written summary is a
 * second copy of the policy, and a second copy drifts: the page gets corrected and
 * the sentence in someone's inbox stays wrong forever. It names the day and the
 * pages, and the pages are the text. That is also what keeps this a template — the
 * same words serve every future change, and nothing is composed per version.
 *
 * One var: `changedOn`, the day the text changed, in the words the pages print.
 * The two addresses are constants here because they are product facts, not caller
 * data, and a test holds them to the landing routes.
 *
 * One rule for whoever edits this next: do not add a sentence saying what changed.
 * If a change is big enough to need explaining, it needs a page of its own, and
 * this message points at it.
 */

import { compose, type RenderedMail } from './shared';

/** Where the two legal pages live. Pinned to the landing routes by `mail.test.ts`. */
export const POLICY_PAGES = ['https://eisora.syn-forge.com/privacy', 'https://eisora.syn-forge.com/terms'] as const;

/**
 * The day, spelled the way the pages spell it: `2026-12-21` becomes
 * "21 December 2026". It lives here rather than in each caller so the mail, the
 * endpoint the deploy calls and the script an operator runs cannot print three
 * different days for the same version.
 */
export function longDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const months = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  const month = match ? months[Number(match[2]) - 1] : undefined;
  const day = match ? Number(match[3]) : 0;
  if (!match || month === undefined || day < 1 || day > 31) throw new Error(`not a date: ${iso}`);
  return `${day} ${month} ${match[1]}`;
}

export type PolicyUpdatedVars = {
  /** The day the text changed, as the pages print it: "21 December 2026". */
  changedOn: string;
};

export const policyUpdated = {
  /** An obligation the product owes the customer. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. */
  vars: ['changedOn'] as const,

  render(vars: PolicyUpdatedVars): RenderedMail {
    return compose(
      'A change to Eisora’s privacy policy and terms of service',
      [
        `Eisora’s privacy policy and terms of service are updated as of ${vars.changedOn}. Both are on the slips below, and the one that changed carries that date at the top of its page.`,
        'Thank you for being someone who reads this. The page is the whole of it, word for word, which is why this note sends you there rather than a shortened version that could drift away from the real thing.',
        {
          text: 'Nothing here needs doing. If you would rather not carry on, disconnect your key in the dashboard, or write to us to have your account record deleted.',
          marked: true,
        },
      ],
      POLICY_PAGES,
    );
  },
};
