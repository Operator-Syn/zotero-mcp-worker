/**
 * The mail a customer gets each time their Zotero key is disconnected.
 *
 * It answers "your key is gone": what was deleted, what remains, and the one step
 * to connect again. It goes out on every real removal (issue #247), as the
 * evidence that nobody else did it. It takes no vars: nothing in it varies, and so
 * nothing about the key, the library or the customer can leak into it.
 *
 * There is no gratitude in it and none belongs here: nothing was given. The mark
 * goes on the line that matters if the customer did not do this — the key is still
 * live at Zotero, and deleting it there is the remedy.
 *
 * The labels are the dashboard's own words
 * (`apps/dashboard/src/components/ConnectPage.tsx`: "Connect this key"). A service
 * message: no unsubscribe link, no footer, and no reply invited, because the
 * mailer sets no `Reply-To`.
 */

import { compose, type RenderedMail } from './shared';

export type KeyRemovedVars = Record<string, never>;

export const keyRemoved = {
  /** A message the recipient's own action caused. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. None. */
  vars: [] as const,

  render(_vars: KeyRemovedVars): RenderedMail {
    return compose('Your Zotero key was removed from Eisora', [
      // "the copies of your files are deleted" and not "every copy": `deleteTenantCopies`
      // stops at a page cap and logs that more may remain, so a completeness guarantee here
      // would be a promise the code refuses to make. What the customer is told is what the
      // disconnect did, and the policy owns the scheduled expiry and the backup copy.
      'Your Zotero key is disconnected. The encrypted copy of it is gone, and Eisora deleted the copies of your files it had stored.',
      'Your account is still here, and anything you have paid for is still on it.',
      {
        text: 'The key itself stays valid at zotero.org. If you did not disconnect it, delete it there so it can no longer be used.',
        marked: true,
      },
      'To connect again, sign in, paste a Zotero API key, and choose "Connect this key".',
    ]);
  },
};
