/**
 * The mail a customer gets each time a Zotero key is connected or replaced.
 *
 * It answers "your key is connected", and it is the only evidence a customer has
 * that nobody else did it, which is why it goes out on every such event (issue
 * #247) and not once per tenant. This file owns the copy and nothing else: the
 * call site passes the endpoint in and never writes a sentence.
 *
 * The voice is a person telling them something they need to know — short
 * sentences, second person, no system voice — and the one line they must not skim
 * is marked, because a change they did not make is the reason the message exists.
 *
 * Never in the message: any part of the key, its ciphertext, a library id or an
 * item title. The labels are the dashboard's own words
 * (`apps/dashboard/src/components/ConnectPage.tsx`: "Disconnect Zotero key"), so
 * there is one phrasing to keep true. A service message: the customer's own
 * action caused it, so it carries no unsubscribe link and no footer — and it
 * invites no reply, because the mailer sets no `Reply-To`.
 */

import { compose, type RenderedMail, retentionDays } from './shared';

export interface KeyAddedVars {
  /** The MCP endpoint address to give the assistant: `env.MCP_RESOURCE`. */
  endpoint: string;
}

export const keyAdded = {
  /** A message the recipient's own action caused. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. A var outside this list is a programming error. */
  vars: ['endpoint'] as const,

  render(vars: KeyAddedVars): RenderedMail {
    if (!/^https?:\/\/\S+$/.test(vars.endpoint)) {
      throw new Error('key-added: endpoint must be an http(s) address');
    }
    return compose(
      'Your Zotero key is connected to Eisora',
      [
        `All set — your Zotero key is connected, so your assistant can reach your library now. It can search it, read the records and notes, and fetch the PDFs attached to them.`,
        `Eisora stores the key encrypted. When you ask for a PDF, a copy of the file is kept and deleted after ${retentionDays()}.`,
        {
          text: 'If this was not you, choose "Disconnect Zotero key" in the dashboard. That deletes the key and the copies of your files Eisora stored — and the key itself stays valid at zotero.org until you delete it there.',
          marked: true,
        },
        "One step left: add this address as a connector in your assistant's settings, and sign in when it asks.",
      ],
      vars.endpoint,
    );
  },
};
