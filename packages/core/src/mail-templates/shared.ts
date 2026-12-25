/**
 * What every template shares: the shape of a rendered message, the paper it is
 * written on, and the helpers that keep copy safe to put in HTML. Copy itself
 * lives one file per message beside this one; nothing here says a sentence to a
 * customer.
 *
 * **The shell is inline-styled on purpose.** Outlook's renderer drops a `<head>`
 * stylesheet and ignores custom properties, so a message that depended on either
 * would arrive as a bare document for a large share of readers. Every colour and
 * size below is an attribute on the element that uses it; there is no `<style>`
 * block to lose.
 *
 * The plain-text part is not a fallback: it is the message, and it carries the
 * same sentences undecorated. Someone reading it in a terminal should not be able
 * to tell that anything was lost.
 */

import { RETENTION_DAYS } from '@zmcp/mcp-core';
import {
  CARD_WIDTH_PX,
  desk,
  deskDeep,
  ink,
  inkSoft,
  manila,
  marker,
  mono,
  paper,
  paperOld,
  redPen,
  serif,
} from './palette';

export interface RenderedMail {
  subject: string;
  text: string;
  html: string;
}

/** The footer every non-transactional message carries, appended by the mailer, never by a template. */
export interface MailFooter {
  /** One sentence saying why the message arrived and what the link does. */
  text: string;
  /** The link's words. */
  label: string;
  /** The removal link, with the token already in it. */
  href: string;
}

/**
 * The footer a non-transactional message carries: a line on the desk below the sheet, in ink-soft,
 * carrying the removal link. The mailer appends it after the template renders, so a template cannot
 * forget it and a service message never gets one. The plain-text part carries the same sentence and
 * the link, as it carries every other sentence.
 */
export function withFooter(mail: RenderedMail, footer: MailFooter): RenderedMail {
  const body = `${escapeHtml(footer.text)} <a href="${escapeHtml(footer.href)}" style="color:${redPen}; text-decoration:underline;">${escapeHtml(footer.label)}</a>`;
  const html = mail.html.replace(
    '\n</body>',
    `
  <table role="presentation" align="center" width="${CARD_WIDTH_PX}" cellpadding="0" cellspacing="0" border="0" style="width:100%; max-width:${CARD_WIDTH_PX}px;">
    <tr>
      <td style="padding:0 12px 28px 12px; text-align:center; color:${inkSoft}; font-family:${serif}; font-size:12px; line-height:1.6; background-color:${desk};">
        <p style="margin:0;">${body}</p>
      </td>
    </tr>
  </table>
</body>
`,
  );
  const text = `${mail.text.trimEnd()}\n\n${footer.text}\n${footer.label}: ${footer.href}\n`;
  return { ...mail, text, html };
}

/**
 * A paragraph, or a paragraph carrying the one sentence a reader must not skim:
 * the pen mark this product highlights with, on the line that matters most — a
 * change the reader may not have made.
 */
export type Paragraph = string | { readonly text: string; readonly marked: true };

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

function paragraphText(paragraph: Paragraph): string {
  return typeof paragraph === 'string' ? paragraph : paragraph.text;
}

function paragraphHtml(paragraph: Paragraph): string {
  const body = escapeHtml(paragraphText(paragraph));
  if (typeof paragraph === 'string') {
    return `<p style="margin:0 0 16px 0;">${body}</p>`;
  }
  // A highlighter is drawn behind the words, not given to them: the padding keeps
  // the mark off the glyphs, and `box-decoration-break:clone` keeps it correct
  // when the sentence wraps across two lines in a narrow client.
  return `<p style="margin:0 0 16px 0;"><span style="background-color:${marker}; padding:2px 4px; -webkit-box-decoration-break:clone; box-decoration-break:clone;">${body}</span></p>`;
}

/**
 * The message as plain text and as HTML, from one list of paragraphs.
 *
 * `code` is an address to copy rather than read, so it is set apart: a slip of
 * older paper in a monospaced face, and its own line in the text part. It takes
 * more than one address because a message can name more than one document — the
 * notice that the legal pages changed names both — and each gets its own slip, so
 * two addresses never run together into one unreadable line.
 */
export function compose(
  subject: string,
  paragraphs: readonly Paragraph[],
  code?: string | readonly string[],
): RenderedMail {
  const slips = code === undefined ? [] : typeof code === 'string' ? [code] : [...code];
  const lines = paragraphs.map(paragraphText);
  const text = `${(slips.length === 0 ? lines : [...lines, ...slips]).join('\n\n')}\n`;

  const content = [
    `<h1 style="margin:18px 0 0 0; color:${ink}; font-family:${serif}; font-size:23px; line-height:1.28; font-weight:600;">${escapeHtml(subject)}</h1>`,
    ...paragraphs.map(paragraphHtml),
    ...slips.map(
      (slip) =>
        `<p style="margin:0 0 16px 0;"><span style="display:inline-block; padding:9px 12px; background-color:${paperOld}; border:1px solid ${deskDeep}; color:${ink}; font-family:${mono}; font-size:13px; line-height:1.45; word-break:break-all;">${escapeHtml(slip)}</span></p>`,
    ),
  ].join('\n            ');

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0; padding:0; background-color:${desk};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${desk};">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" align="center" width="${CARD_WIDTH_PX}" cellpadding="0" cellspacing="0" border="0" style="width:100%; max-width:${CARD_WIDTH_PX}px; background-color:${paper}; border:1px solid ${deskDeep}; box-shadow:0 1px 2px rgba(29,27,24,0.08), 0 10px 26px rgba(29,27,24,0.07);">
          <tr>
            <td style="background-color:${manila}; padding:9px 26px; color:${ink}; font-family:${serif}; font-size:12px; line-height:1.4; letter-spacing:0.16em; text-transform:uppercase;">Eisora</td>
          </tr>
          <tr>
            <td style="padding:0 26px; color:${ink}; font-family:${serif}; font-size:16px; line-height:1.62;">
              <div style="height:3px; width:52px; background-color:${redPen}; font-size:0; line-height:0;">&nbsp;</div>
              ${content}
            </td>
          </tr>
          <tr>
            <td style="padding:0 26px 24px 26px; font-size:0; line-height:0;">&nbsp;</td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
  return { subject, text, html };
}
