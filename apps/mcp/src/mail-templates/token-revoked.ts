/**
 * The mail a customer gets each time they revoke an access token.
 *
 * It answers "that token is gone": it no longer works, anything configured with
 * it will be refused, and how to make another. It goes out on every real
 * revocation (issue #248), as the evidence that nobody else did it. It takes no
 * vars: nothing in it varies, so neither the token, its hash nor the customer's
 * label can leak into it, and the label is not repeated because the row that
 * held it is already deleted. A service message: no unsubscribe link and no
 * footer.
 *
 * The labels are the dashboard's own words
 * (`apps/dashboard/src/components/AccessTokens.tsx`: "access tokens", "Make a token").
 */

import { compose, type RenderedMail } from './shared';

export type TokenRevokedVars = Record<string, never>;

export const tokenRevoked = {
  /** A message the recipient's own action caused. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. None. */
  vars: [] as const,

  render(_vars: TokenRevokedVars): RenderedMail {
    return compose('An Eisora access token was revoked', [
      'An access token on your Eisora account was revoked. It no longer works: anything still configured with it, such as an assistant or a script, will be refused.',
      'Your Zotero key and your other access tokens are not affected.',
      {
        text: 'If you did not revoke it, sign in to the dashboard and check your tokens and your Zotero key.',
        marked: true,
      },
      'To make another, sign in to the dashboard, give the new one a label under "access tokens" and choose "Make a token". An account can hold at most five.',
    ]);
  },
};
