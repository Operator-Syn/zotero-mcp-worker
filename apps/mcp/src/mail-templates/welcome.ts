/**
 * The welcome a new customer gets when their Zotero key first connects.
 *
 * This file owns the copy and nothing else: the call site (issue #135) passes
 * the endpoint in as a var and never writes a sentence of it. Two numbers are
 * never typed here. The retention period is `RETENTION_DAYS`, the one promise
 * the bucket and the privacy policy also keep, and the endpoint is whatever the
 * caller reads from `env.MCP_RESOURCE`, so the address in the mail is the
 * address the Worker actually serves.
 *
 * It is a service message: the customer's own action (pasting a key) caused it,
 * which is why it carries no unsubscribe link. The tone is plain on purpose.
 */

import { RETENTION_DAYS } from '../retention';

export interface WelcomeVars {
  /** The MCP endpoint address to give the assistant: `env.MCP_RESOURCE`. */
  endpoint: string;
}

export interface RenderedMail {
  subject: string;
  text: string;
  html: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function days(): string {
  const count: number = RETENTION_DAYS;
  return `${count} ${count === 1 ? 'day' : 'days'}`;
}

export const welcome = {
  /** A message the recipient's own action caused. See `docs/15-email.md`. */
  class: 'service' as const,
  /** Every var the message reads. A var outside this list is a programming error. */
  vars: ['endpoint'] as const,

  render(vars: WelcomeVars): RenderedMail {
    if (!/^https?:\/\/\S+$/.test(vars.endpoint)) {
      throw new Error('welcome: endpoint must be an http(s) address');
    }
    const subject = 'Your Zotero library is connected to Eisora';
    const paragraphs = [
      'Your assistant can now search your Zotero library, read its items and notes, and fetch the PDFs attached to them.',
      `Eisora stores your Zotero key, encrypted; the permissions that key has, as Zotero reported them; and the email address of your account. When you ask for a PDF, a copy of the file is kept and deleted after ${days()}.`,
      'To stop this, open the dashboard and choose "Disconnect Zotero key" in the connected state. Disconnecting deletes the key and every stored copy of your files.',
      "To use it, add this address as a connector in your assistant's settings and sign in when it asks:",
    ];
    const footer = 'You are receiving this once because you connected a Zotero key.';

    const text = `${[...paragraphs, vars.endpoint, footer].join('\n\n')}\n`;
    const html = [
      '<!doctype html>',
      '<html lang="en"><body style="font-family: sans-serif; line-height: 1.5; max-width: 40rem;">',
      `<h1 style="font-size: 1.25rem;">${escapeHtml(subject)}</h1>`,
      ...paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`),
      `<p><code>${escapeHtml(vars.endpoint)}</code></p>`,
      `<p style="color: #555;">${escapeHtml(footer)}</p>`,
      '</body></html>',
      '',
    ].join('\n');
    return { subject, text, html };
  },
};
