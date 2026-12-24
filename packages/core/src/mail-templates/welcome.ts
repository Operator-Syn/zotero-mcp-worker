/**
 * The mail an account gets the first time it signs in, before any Zotero key
 * exists (issue #249).
 *
 * It is the message that says what to do next, so it is sent from the sign-in,
 * not from the first key: a person who signs in and stops has still been told,
 * and a person on their third key is not welcomed again. Once per account ever
 * is not decided here. The call site claims `welcome:<account id>` in
 * `email_log`, and a returning sign-in finds the key spent
 * (`docs/08-mail.md`).
 *
 * The copy is one sentence on what the assistant will be able to do, then the
 * three steps in the order a person does them: connect a Zotero key, copy the
 * endpoint, add it to the assistant. The endpoint and the retention number are
 * never typed here: the caller passes the address in, and the number is worded
 * from `RETENTION_DAYS`. Nothing in it is marked, because nothing in it reports
 * a change the reader may not have made; that is `key-added`'s job, and this
 * message does not repeat it.
 *
 * A service message: signing in is the recipient's own action, so it carries no
 * unsubscribe link and invites no reply.
 */

import { compose, type RenderedMail, retentionDays } from './shared';

export interface WelcomeVars {
  /** The MCP endpoint address to give the assistant. */
  endpoint: string;
}

export const welcome = {
  /** A message the recipient's own action caused. See `docs/08-mail.md`. */
  class: 'service' as const,
  /** Every var the message reads. A var outside this list is a programming error. */
  vars: ['endpoint'] as const,

  render(vars: WelcomeVars): RenderedMail {
    if (!/^https?:\/\/\S+$/.test(vars.endpoint)) {
      throw new Error('welcome: endpoint must be an http(s) address');
    }
    return compose(
      'Welcome to Eisora',
      [
        'Once you finish the three steps below, your assistant can search your Zotero library, read the records and notes, and fetch the PDFs attached to them.',
        '1. Connect a Zotero key. Sign in to the Eisora dashboard and paste a key from your Zotero account settings; Eisora stores it encrypted.',
        '2. Copy the address below.',
        "3. Add that address as a connector in your assistant's settings, and sign in when it asks.",
        `When you ask for a PDF, a copy of the file is kept and deleted after ${retentionDays()}.`,
      ],
      vars.endpoint,
    );
  },
};
