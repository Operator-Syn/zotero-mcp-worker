/**
 * What every template shares: the shape of a rendered message and the two
 * helpers that keep copy safe to put in HTML. Copy itself lives one file per
 * message beside this one; nothing here says a sentence to a customer.
 */

import { RETENTION_DAYS } from '../retention';

export interface RenderedMail {
  subject: string;
  text: string;
  html: string;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** The retention promise, worded from `RETENTION_DAYS` so no template types the number. */
export function retentionDays(): string {
  const count: number = RETENTION_DAYS;
  return `${count} ${count === 1 ? 'day' : 'days'}`;
}

/** The message as plain text and as a minimal HTML document, from one list of paragraphs. */
export function compose(subject: string, paragraphs: readonly string[], code?: string): RenderedMail {
  const text = `${(code === undefined ? paragraphs : [...paragraphs, code]).join('\n\n')}\n`;
  const html = [
    '<!doctype html>',
    '<html lang="en"><body style="font-family: sans-serif; line-height: 1.5; max-width: 40rem;">',
    `<h1 style="font-size: 1.25rem;">${escapeHtml(subject)}</h1>`,
    ...paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`),
    ...(code === undefined ? [] : [`<p><code>${escapeHtml(code)}</code></p>`]),
    '</body></html>',
    '',
  ].join('\n');
  return { subject, text, html };
}
