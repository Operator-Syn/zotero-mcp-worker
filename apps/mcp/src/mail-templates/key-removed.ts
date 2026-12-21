/**
 * The mail a customer gets each time their Zotero key is disconnected.
 *
 * It answers "your key is gone": what was deleted, what remains, and the one
 * step to connect again. It goes out on every real removal (issue #247), as the
 * evidence that nobody else did it. It takes no vars: nothing in it varies, and
 * so nothing about the key, the library or the customer can leak into it.
 *
 * The labels are the dashboard's own words
 * (`apps/dashboard/src/components/ConnectPage.tsx`: "Connect this key"). A
 * service message: no unsubscribe link and no footer.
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
      'The Zotero key on your Eisora account was disconnected. Eisora deleted its encrypted copy of the key and every stored copy of your files.',
      'Your Eisora account and any payment history remain. The key itself stays valid at zotero.org until you delete it there; if you did not disconnect it, delete it there so it can no longer be used.',
      'To connect again, sign in to the dashboard, paste a Zotero API key and choose "Connect this key".',
    ]);
  },
};
