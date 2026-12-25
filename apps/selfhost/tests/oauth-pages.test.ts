import { describe, expect, it } from 'bun:test';
import { consentPage, displayText, errorPage, escapeHtml, htmlResponse } from '../src/oauth/pages';

/**
 * The only HTML this server writes: the consent page and the pages that explain a refused sign-in. Everything on the
 * consent page about the client is something the client chose, because anyone can register a client without a
 * credential, so each of those values is untrusted text. These tests are written as attacks.
 */

const view = (overrides: Partial<Parameters<typeof consentPage>[0]> = {}): Parameters<typeof consentPage>[0] => ({
  clientName: 'Claude',
  redirectHost: 'claude.ai',
  redirectIsLoopback: false,
  handle: 'handle-0123456789',
  instanceHost: 'mcp.example.com',
  writesEnabled: false,
  ...overrides,
});

const TAGS = new Set([
  'html',
  'head',
  'meta',
  'title',
  'style',
  'body',
  'main',
  'h1',
  'p',
  'form',
  'input',
  'button',
  'strong',
  'em',
  'small',
  'ul',
  'li',
  'div',
  'span',
  'a',
]);
const ATTRIBUTES = new Set(['lang', 'charset', 'name', 'content', 'type', 'value', 'method', 'action', 'class']);

/** Throws unless the page is only known tags with known, quoted attributes and text with no angle bracket in it. */
function audit(html: string, extraAttributes: readonly string[] = []): void {
  const allowed = new Set([...ATTRIBUTES, ...extraAttributes]);
  const tokens = html.replace(/^<!doctype html>\s*/i, '').split(/(<[^<>]*>)/);
  tokens.forEach((token, index) => {
    if (index % 2 === 0) {
      if (/[<>]/.test(token)) throw new Error(`a raw angle bracket in text: ${token.slice(0, 40)}`);
      return;
    }
    const match = /^<(\/?)([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"<>]*")?)*)\s*>$/.exec(token);
    if (match === null) throw new Error(`a tag that is not well formed: ${token.slice(0, 60)}`);
    if (!TAGS.has(match[2] ?? '')) throw new Error(`a tag that is not the page's own: ${match[2]}`);
    for (const attribute of (match[3] ?? '').replace(/="[^"]*"/g, '').matchAll(/\s+([a-z-]+)/g)) {
      if (!allowed.has(attribute[1] ?? '')) throw new Error(`an attribute that is not the page's own: ${attribute[1]}`);
    }
  });
}

const PAYLOADS = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  "' onmouseover='alert(1)",
  '</title><svg onload=alert(1)>',
  '<a href="javascript:alert(1)">x</a>',
  ['`$', '{alert(1)}`'].join(''),
  '&lt;already&gt; &amp; &#60;',
  '<!--',
  '<style>*{display:none}</style>',
  '\u0000<b>',
];

describe('escaping', () => {
  it('turns every character that can open or close markup into an entity', () => {
    expect(escapeHtml(`<>&"'\``)).toBe('&lt;&gt;&amp;&quot;&#39;&#96;');
    expect(escapeHtml('plain text 123')).toBe('plain text 123');
    expect(escapeHtml('&lt;')).toBe('&amp;lt;');
  });
});

describe('text taken from a client, before it is shown', () => {
  it('drops control, zero-width and direction-changing characters, which can disguise one name as another', () => {
    expect(displayText('Cla\u202Eude\u202C')).toBe('Claude');
    expect(displayText('a\u200Bb\u200Dc\uFEFFd\u2060e')).toBe('abcde');
    expect(displayText('a\u0000b\u0007c\u001Bd\u009Be')).toBe('abcde');
    expect(displayText('x\u2066y\u2069z')).toBe('xyz');
  });

  it('turns every run of whitespace, new lines included, into one space and trims the ends', () => {
    expect(displayText('  Open \n\t  Notebook   ')).toBe('Open Notebook');
    expect(displayText('line one\r\nline two')).toBe('line one line two');
  });

  it('cuts a long name short with an ellipsis, by characters, never in the middle of one', () => {
    const long = 'N'.repeat(500);
    const shown = displayText(long);
    expect(shown.length).toBeLessThanOrEqual(81);
    expect(shown.endsWith('…')).toBe(true);
    const emoji = displayText('😀'.repeat(200));
    expect(emoji).not.toContain('\uFFFD');
    expect([...emoji].length).toBeLessThanOrEqual(81);
  });

  it('leaves an ordinary name alone, and gives an empty or unusable one a plain stand-in', () => {
    expect(displayText('Claude')).toBe('Claude');
    expect(displayText('Zotero für Ünïcode')).toBe('Zotero für Ünïcode');
    expect(displayText('')).toBe('an unnamed app');
    expect(displayText('\u200B\u200C   ')).toBe('an unnamed app');
    expect(displayText(undefined)).toBe('an unnamed app');
  });
});

describe('the consent page', () => {
  it('shows the client, where access will be sent and what this server is, and has two buttons that post to it', () => {
    const html = consentPage(view());
    expect(html).toContain('Claude');
    expect(html).toContain('claude.ai');
    expect(html).toContain('mcp.example.com');
    expect(html).toMatch(/<form method="post" action="\/authorize">/);
    expect(html).toMatch(/<input type="hidden" name="handle" value="handle-0123456789">/);
    expect(html).toMatch(/<button[^>]*name="decision"[^>]*value="approve"/);
    expect(html).toMatch(/<button[^>]*name="decision"[^>]*value="deny"/);
  });

  it.each(PAYLOADS)('shows %p as text, wherever the client could put it', (payload) => {
    const html = consentPage(
      view({ clientName: payload, redirectHost: payload, handle: payload, instanceHost: payload }),
    );
    // The page is only its own tags, with only its own attributes, and its text has no angle bracket in it.
    expect(() => audit(html)).not.toThrow();
    expect(html).not.toMatch(/<(script|img|svg|a|iframe)\b/i);
  });

  it('is audited by something that would notice an injection, so the check above means what it says', () => {
    expect(() => audit('<p>fine</p>')).not.toThrow();
    expect(() => audit('<p>a<script>alert(1)</script></p>')).toThrow(/tag/);
    expect(() => audit('<input value="x" onmouseover="alert(1)">')).toThrow(/attribute/);
    expect(() => audit('<input value="x"><img src=x>')).toThrow(/tag/);
    expect(() => audit('<p>1 < 2</p>')).toThrow();
    expect(() => audit('<p a=unquoted>x</p>')).toThrow();
  });

  it('loads and runs nothing: no script, no link, no image, no font, no frame, no base', () => {
    const html = consentPage(view({ redirectIsLoopback: true }));
    expect(html).not.toMatch(/<(script|link|img|iframe|object|embed|base|audio|video|source)\b/i);
    expect(html).not.toMatch(/\s(src|href|srcset|data|poster)=/i);
    expect(html).not.toMatch(/url\(/i);
    expect(html).not.toMatch(/@import/i);
    expect(html).not.toMatch(/https?:\/\//i);
  });

  it('says plainly that the app named itself, so the name is not taken as proof of who it is', () => {
    expect(consentPage(view())).toMatch(/registered itself|name is not verified/i);
  });

  it('warns when the access goes to an app on this computer, and only then', () => {
    expect(consentPage(view({ redirectIsLoopback: true, redirectHost: 'localhost' }))).toMatch(
      /on (this|your) computer/i,
    );
    expect(consentPage(view())).not.toMatch(/on (this|your) computer/i);
  });

  it('says whether this server can change the library, so the person knows what they are allowing', () => {
    expect(consentPage(view({ writesEnabled: true }))).toMatch(/can change|can add|edit/i);
    expect(consentPage(view({ writesEnabled: false }))).toMatch(/read-only|only read|cannot change|can not change/i);
    expect(consentPage(view({ writesEnabled: false }))).not.toMatch(/can change your/i);
  });

  it('names the Google step, since that is what the button does next', () => {
    expect(consentPage(view())).toMatch(/google/i);
  });

  it('cuts a very long client name short rather than pushing the buttons out of sight', () => {
    const html = consentPage(view({ clientName: 'A'.repeat(5000) }));
    expect(html.length).toBeLessThan(6000);
    expect(html).not.toContain('A'.repeat(200));
  });
});

describe('a page that explains a refusal', () => {
  it('shows a title and message as text and links back to the client only by a web address', () => {
    const html = errorPage({
      title: 'Not allowed',
      message: '<b>no</b>',
      returnTo: 'https://claude.ai/api/mcp/auth_callback?error=access_denied&state=a"b',
    });
    expect(() => audit(html, ['href'])).not.toThrow();
    expect(html).toContain('&lt;b&gt;no&lt;/b&gt;');
    expect(html).toContain('href="https://claude.ai/api/mcp/auth_callback?error=access_denied&amp;state=a%22b"');
    expect(html).not.toMatch(/<b>no/);
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,<script>1</script>',
    'vscode://x',
    'file:///etc/passwd',
    '//evil.example/x',
    '/relative',
    '',
  ])('will not link to %p', (returnTo) => {
    const html = errorPage({ title: 'Stopped', message: 'No.', returnTo });
    expect(html).not.toMatch(/<a\b/);
    expect(html).not.toMatch(/\shref=/);
  });

  it('has no link at all when it has nowhere to send the person back to', () => {
    expect(errorPage({ title: 'Stopped', message: 'No.' })).not.toMatch(/<a\b/);
  });
});

describe('how a page is sent', () => {
  it('cannot be framed, cached, sniffed or run, and says so in headers', async () => {
    const response = htmlResponse('<p>x</p>', 200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    // `no-referrer` would make a browser send `Origin: null` with the consent form, and `guard.ts` refuses that.
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toContain('script-src');
    expect(csp).not.toMatch(/unsafe-eval/);
    expect(await response.text()).toBe('<p>x</p>');
  });

  it('keeps every cookie the provider library set for the consent page, and its own status', () => {
    const library = new Headers();
    library.append('Set-Cookie', '__Host-oauth-consent-abc=1; Path=/; Secure; HttpOnly; SameSite=Lax');
    library.append('Set-Cookie', '__Host-oauth-consent-def=2; Path=/; Secure; HttpOnly; SameSite=Lax');
    library.set('Content-Security-Policy', "frame-ancestors 'none'");
    const response = htmlResponse('<p>x</p>', 403, library);
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie().length).toBe(2);
    // Its own policy replaces the library's, and is at least as strict.
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
});
