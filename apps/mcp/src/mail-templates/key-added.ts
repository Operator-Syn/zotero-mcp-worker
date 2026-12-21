/**
 * The mail a customer gets each time a Zotero key is connected or replaced.
 *
 * It answers "your key is connected", and it is the only evidence a customer
 * has that nobody else did it, which is why it goes out on every such event
 * (issue #247) and not once per tenant. This file owns the copy and nothing
 * else: the call site passes the endpoint in and never writes a sentence.
 *
 * Never in the message: any part of the key, its ciphertext, a library id or
 * an item title. The labels are the dashboard's own words
 * (`apps/dashboard/src/components/ConnectPage.tsx`: "Disconnect Zotero key"),
 * so there is one phrasing to keep true. A service message: the customer's own
 * action caused it, so it carries no unsubscribe link and no footer.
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
      'A Zotero key was connected to Eisora',
      [
        'A Zotero key was just connected to your Eisora account. Your assistant can now search your own Zotero library, read its items and notes, and fetch the PDFs attached to them.',
        `Eisora stores the key encrypted. When you ask for a PDF, a copy of the file is kept and deleted after ${retentionDays()}.`,
        'If this was not you, open the dashboard and choose "Disconnect Zotero key". Disconnecting deletes the key and every stored copy of your files. The key itself stays valid at zotero.org until you delete it there.',
        "To use it, add this address as a connector in your assistant's settings and sign in when it asks:",
      ],
      vars.endpoint,
    );
  },
};
