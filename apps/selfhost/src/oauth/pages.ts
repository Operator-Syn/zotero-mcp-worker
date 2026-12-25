/**
 * The only HTML this server writes: the consent page, and the pages that explain a refused sign-in.
 *
 * Everything on the consent page about the client (its name, where it sends the access) is chosen by whoever
 * registered it, and anyone can register one without a credential, so each of those values is untrusted text. They go
 * through `displayText` (drop what can disguise one name as another, cut to a length that fits) and then `escapeHtml`
 * on the way out; the page has no script, no link, no image and nothing loaded from anywhere, so there is no place for
 * an injected value to run even if one got past. The headers say the same thing again (`htmlResponse`).
 */

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

/** Characters that can open or close markup, in text or in a quoted attribute. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"'`]/g, (char) => ENTITIES[char] ?? char);
}

const MAX_DISPLAY_CHARACTERS = 80;
const UNNAMED = 'an unnamed app';

/**
 * A client-supplied name, made fit to show: format characters (zero-width, direction overrides) and control characters
 * removed, every run of whitespace one space, at most 80 characters, and a plain stand-in for nothing at all. A name
 * that reads as one app but is another is the point of a spoofed consent page, and an override character is how it is
 * done.
 */
export function displayText(value: string | undefined): string {
  const cleaned = (value ?? '')
    .replace(/\p{Cf}/gu, '')
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') return UNNAMED;
  const characters = [...cleaned];
  return characters.length > MAX_DISPLAY_CHARACTERS
    ? `${characters.slice(0, MAX_DISPLAY_CHARACTERS).join('')}…`
    : cleaned;
}

export interface ConsentView {
  clientName: string;
  /** The host the access will be sent to: where the client's redirect address points. */
  redirectHost: string;
  /** True when that address is on the computer the person is using, which is the one thing worth a warning. */
  redirectIsLoopback: boolean;
  /** The one-use handle the provider library bound to this browser. */
  handle: string;
  /** This server's public host name, so the person can see which server they are about to sign in to. */
  instanceHost: string;
  writesEnabled: boolean;
}

const STYLE = [
  'body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a;background:#fff}',
  'h1{font-size:1.4rem}',
  'button{font:inherit;padding:.6rem 1.2rem;margin:.25rem .5rem .25rem 0;border:1px solid #444;border-radius:.4rem;background:#fff;cursor:pointer}',
  'button.primary{background:#1a1a1a;color:#fff}',
  'small{color:#555}',
  '.warn{border-left:4px solid #b45309;padding:.25rem .75rem;background:#fff7ed}',
].join('');

function document(title: string, body: string): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    `<head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>`,
    `<body>${body}</body>`,
    '</html>',
  ].join('\n');
}

/** What the person sees before anything is sent to Google: who is asking, where the access goes, what it allows. */
export function consentPage(view: ConsentView): string {
  const name = escapeHtml(displayText(view.clientName));
  const host = escapeHtml(displayText(view.redirectHost));
  const instance = escapeHtml(displayText(view.instanceHost));
  const local = view.redirectIsLoopback
    ? '<p class="warn"><strong>This sends access to an app on this computer.</strong> Continue only if you just started connecting from that app.</p>'
    : '';
  const access = view.writesEnabled
    ? 'This server can change your Zotero library as well as read it.'
    : 'This server is read-only: it can read your Zotero library but cannot change it.';
  return document(
    `Connect ${displayText(view.clientName)}`,
    [
      `<h1>Connect ${name} to your Zotero library?</h1>`,
      `<p>The app ${name} registered itself with <strong>${instance}</strong>. Its name is not verified: anyone can choose any name.</p>`,
      `<p>If you continue, you will sign in with Google, and access to this server will be sent to <strong>${host}</strong>.</p>`,
      local,
      `<p>${access}</p>`,
      '<form method="post" action="/authorize">',
      `<input type="hidden" name="handle" value="${escapeHtml(view.handle)}">`,
      '<button class="primary" type="submit" name="decision" value="approve">Continue with Google</button>',
      '<button type="submit" name="decision" value="deny">Cancel</button>',
      '</form>',
      '<p><small>Only continue if you started this connection yourself.</small></p>',
    ].join('\n'),
  );
}

/** Only an address a browser can follow: the one the provider validated against the client's registration. */
function safeReturn(returnTo: string | undefined): string | null {
  if (returnTo === undefined) return null;
  try {
    const url = new URL(returnTo);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

/** A refusal in words: what stopped, and, when the client's own address is known, a way back to it. */
export function errorPage(input: { title: string; message: string; returnTo?: string }): string {
  const back = safeReturn(input.returnTo);
  return document(
    input.title,
    [
      `<h1>${escapeHtml(input.title)}</h1>`,
      `<p>${escapeHtml(input.message)}</p>`,
      back === null ? '' : `<p><a href="${escapeHtml(back)}">Return to the app</a></p>`,
    ].join('\n'),
  );
}

/**
 * A page as a response: not framed, cached or sniffed, given no referrer to any other site, and with a policy that
 * allows its own styling and nothing else. Headers already set (the consent cookie the provider library adds) are
 * kept; the policy is this file's, replacing the library's, which only forbade framing.
 *
 * The referrer policy is `same-origin`, not `no-referrer`: with `no-referrer` a browser serialises the `Origin` of the
 * consent form's POST as `null` (Fetch, "append a request `Origin` header"), and `guard.ts` rightly refuses `null`, so
 * the person could never approve. `same-origin` sends nothing to Google or to the app the person is sent back to, and
 * leaves `Origin` as this server's own name on a form posted back to it.
 */
export function htmlResponse(html: string, status: number, headers?: Headers): Response {
  const out = new Headers(headers);
  out.set('Content-Type', 'text/html; charset=utf-8');
  out.set(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  );
  out.set('X-Frame-Options', 'DENY');
  out.set('Cache-Control', 'no-store');
  out.set('X-Content-Type-Options', 'nosniff');
  out.set('Referrer-Policy', 'same-origin');
  return new Response(html, { status, headers: out });
}
