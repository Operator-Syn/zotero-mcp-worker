/**
 * The mail a customer gets each time an access token is created.
 *
 * It answers "a token was made": which one (by the label the customer gave it),
 * when, that at most five can exist, and that the token itself cannot be shown
 * again. It goes out on every creation (issue #248), as the evidence that nobody
 * else made it. A service message: the customer's own action caused it, so it
 * carries no unsubscribe link and no footer.
 *
 * Never in the message: the token, its hash or any prefix of either. The only
 * var is the label, so nothing else can reach the copy.
 *
 * The label is customer-supplied text, the only untrusted value in any message
 * so far, and two things are done with it here:
 *
 * - Escaping. It is passed to `compose` raw, and `compose` runs `escapeHtml`
 *   over every paragraph for the HTML part while the text part keeps the
 *   customer's own characters. Escaping here as well would double-escape the
 *   HTML (`&amp;lt;`) and corrupt the text part, so the one escape lives in
 *   `compose`, and the label never touches the subject, which is not a place
 *   a label belongs.
 * - Length. The route already refuses a label over 60 characters, but a
 *   template must not rely on its caller, so the message shows at most
 *   `LABEL_SHOWN_MAX` (40) characters, counted in code points so an emoji is
 *   not cut in half, then an ellipsis. Forty is enough to recognise "Claude
 *   Desktop" or "work laptop, Cursor" and short enough that no label can turn
 *   one sentence into a wall of text. Control characters are dropped.
 *
 * The instant is deliberately absent. The message is sent inside the request that
 * created the token, so the mail's own `Date` header is the record, and a template
 * that formatted a clock would be printing a log line at a customer — to say
 * nothing of the clock read, which a template does not get to take.
 *
 * The button word is the dashboard's own
 * (`apps/dashboard/src/components/AccessTokens.tsx`: "Revoke"), so there is one phrasing to keep true.
 */

import { compose, type RenderedMail } from './shared';

export interface TokenCreatedVars {
  /** The label the customer gave the token, read from the stored row, never the request body. */
  label: string;
}

/** The most characters of the label the message will show. */
export const LABEL_SHOWN_MAX = 40;

/** At most `LABEL_SHOWN_MAX` code points of the label, control characters removed, an ellipsis when cut. */
function shownLabel(label: string): string {
  const characters = Array.from(label).filter((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code >= 0x20 && code !== 0x7f;
  });
  return characters.length > LABEL_SHOWN_MAX
    ? `${characters.slice(0, LABEL_SHOWN_MAX).join('')}...`
    : characters.join('');
}

export const tokenCreated = {
  /** A message the recipient's own action caused. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. A var outside this list is a programming error. */
  vars: ['label'] as const,

  render(vars: TokenCreatedVars): RenderedMail {
    if (typeof vars.label !== 'string') throw new Error('token-created: label must be a string');
    return compose('An Eisora access token was created', [
      `An access token labelled "${shownLabel(vars.label)}" was just created on your Eisora account.`,
      'An account can hold at most five access tokens at a time. The token itself was shown once, when it was created, and cannot be shown again: Eisora keeps only a fingerprint of it.',
      {
        text: 'If this was not you, open the dashboard and revoke the token. A revoked token stops working at once.',
        marked: true,
      },
    ]);
  },
};
