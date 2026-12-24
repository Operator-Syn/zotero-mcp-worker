/**
 * The mail's theme, in the one form a mail client can hold.
 *
 * Every colour here is a copy of a token in `apps/landing/src/styles/app.css`
 * (`@theme`, the page's own palette). A mail cannot read a CSS custom property —
 * Outlook's renderer drops them — so the hex is written out, and this file is the
 * only place that writes one. A template that needs a colour imports it, so the
 * day the page's palette moves there is one file to change instead of four
 * messages nobody would think to check.
 *
 * The measured contrast, so a later pass does not have to guess (WCAG AA for body
 * text is 4.5:1): ink on paper 15.8, ink-soft on paper 8.6, ink on the slip 14.2,
 * ink on the highlighter 13.6, ink on the manila band 10.5, red pen on paper 5.1,
 * blue pen on paper 8.8.
 *
 * `@font-face` is deliberately absent. No mail client fetches a font to read a
 * notification, so the serif is a stack of faces that are already on the reader's
 * machine, and the page's Libre Caslon Text is simply not the first choice here.
 */

/** The sheet a message is written on. */
export const paper = '#f8f5ec'; // --color-paper
/** An older sheet: the slip the address sits on. */
export const paperOld = '#efe9d8'; // --color-paper-old
/** The surface the sheet lies on. */
export const desk = '#d8d1bd'; // --color-desk
/** The hairline around the sheet, and around the slip. */
export const deskDeep = '#c6bda3'; // --color-desk-deep
/** Body text. */
export const ink = '#1d1b18'; // --color-ink
/** The line under the sheet, quieter than the text. */
export const inkSoft = '#4a463f'; // --color-ink-soft
/** The pen mark that opens every message. */
export const redPen = '#bf352b'; // --color-red-pen
/** The folder tab at the top and the printed name. */
export const manila = '#e3c887'; // --color-manila
/** The highlighter, for the one sentence a reader must not skim past. */
export const marker = '#ffe566'; // --color-marker

/** Body and headings. Faces that exist: the page's webfont is dropped, not faked. */
export const serif = "'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, 'Times New Roman', serif";
/** The address, which is something to copy rather than read. */
export const mono = "ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace";

/** Wide enough for a comfortable line at 16px, narrow enough for a phone. */
export const CARD_WIDTH_PX = 560;
