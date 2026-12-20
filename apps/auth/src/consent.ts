/**
 * The consent page. Every value that came from the client is escaped because a
 * dynamically registered client chooses its own name; the scope wording is
 * ours and is written as a sentence a person can understand.
 */

const SCOPE_TEXT: Record<string, string> = {
  'zotero.read': 'Read your Zotero library',
  'zotero.write': 'Make changes to your Zotero library',
  offline_access: 'Stay connected after this session ends',
};

export function scopeText(scope: string): string {
  return SCOPE_TEXT[scope] ?? `Use the "${scope}" permission`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

export interface ConsentPageInput {
  clientName: string;
  redirectHost: string;
  email: string;
  scopes: string[];
  pending: string;
}

export function renderConsentPage(input: ConsentPageInput): string {
  const name = escapeHtml(input.clientName);
  const scopes = input.scopes.map((scope) => `<li>${escapeHtml(scopeText(scope))}</li>`).join('\n        ');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Authorize ${name}</title>
  </head>
  <body>
    <main>
      <h1>Allow ${name} to use your account?</h1>
      <p>Signed in as ${escapeHtml(input.email)}.</p>
      <p>This app will be able to:</p>
      <ul>
        ${scopes}
      </ul>
      <p>Access will be sent to <strong>${escapeHtml(input.redirectHost)}</strong>.</p>
      <form method="post" action="/authorize/consent">
        <input type="hidden" name="pending" value="${escapeHtml(input.pending)}">
        <button type="submit" name="decision" value="approve">Allow</button>
        <button type="submit" name="decision" value="deny">Deny</button>
      </form>
    </main>
  </body>
</html>`;
}

/** Schemes a `form-action` source must never name, whatever a client registered. */
const NEVER_A_DESTINATION = new Set(['javascript:', 'data:', 'blob:', 'file:', 'vbscript:', 'about:', 'filesystem:']);

/**
 * Where the browser may be sent after the form is posted, as a CSP source: the origin of the redirect URI the
 * authorization provider has already matched to the client's registration, or its scheme for a native app's custom
 * scheme. `null` means name nothing extra.
 *
 * Chromium applies `form-action` to the redirect that follows a form POST, so `'self'` alone refuses the 302 to the
 * client and leaves the person on this page (issue #51). Naming exactly that one destination keeps the directive
 * narrow: it is never a wildcard, and never a destination the provider did not validate.
 */
export function formActionSource(redirectUri: string): string | null {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return null;
  }
  if (NEVER_A_DESTINATION.has(url.protocol)) return null;
  if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin;
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) ? url.protocol : null;
}

/** The consent response's CSP: nothing loads, nothing frames it, and the form may go to us and to the client's redirect. */
export function consentContentSecurityPolicy(redirectUri: string): string {
  const destination = formActionSource(redirectUri);
  const formAction = destination === null ? "'self'" : `'self' ${destination}`;
  return `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action ${formAction}; base-uri 'none'`;
}
