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

/**
 * The page's whole stylesheet, inline because the response's CSP is `default-src 'none'` and nothing may load: no
 * font, no image, no script. The palette and the serif stack are the dashboard's (`apps/dashboard/src/styles/app.css`);
 * its two web fonts are not loaded, so the stack falls back to the system's old-style serif.
 */
const STYLES = `
  :root {
    --desk: #d8d1bd; --desk-deep: #c6bda3; --paper: #f8f5ec; --paper-old: #efe9d8;
    --ink: #1d1b18; --ink-soft: #4a463f; --red: #bf352b; --blue: #25408a; --manila: #e3c887;
    --serif: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
  }
  * { box-sizing: border-box; }
  html { background: var(--desk); }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: start center;
    padding: clamp(1rem, 6vw, 4.5rem) 1rem; color: var(--ink); font-family: var(--serif);
    font-size: 1.0625rem; line-height: 1.55;
    background: radial-gradient(ellipse at 50% 0%, var(--desk) 0%, var(--desk-deep) 100%);
  }
  main {
    position: relative; width: min(100%, 34rem); background: var(--paper);
    padding: clamp(1.5rem, 5vw, 2.75rem); border-radius: 2px;
    box-shadow: 0 1px 0 #fff8 inset, 0 2px 3px #1d1b1822, 0 18px 36px -12px #1d1b1850;
    animation: settle 420ms cubic-bezier(0.16, 1, 0.3, 1) both;
  }
  main::before {
    content: ""; position: absolute; top: -0.9rem; left: 50%; width: 6.5rem; height: 1.7rem;
    transform: translateX(-50%) rotate(-1.5deg); background: var(--manila); opacity: 0.85;
  }
  h1 { margin: 0 0 1.25rem; font-size: clamp(1.5rem, 5.5vw, 1.95rem); line-height: 1.2; font-weight: 700; text-wrap: balance; overflow-wrap: anywhere; }
  .who { margin: 0 0 1.5rem; color: var(--ink-soft); overflow-wrap: anywhere; }
  h2 { margin: 0 0 0.5rem; font-size: 1.0625rem; font-weight: 700; }
  ul { margin: 0 0 1.5rem; padding: 0; list-style: none; }
  li { padding: 0.65rem 0; border-top: 1px solid #1d1b182e; }
  li:last-child { border-bottom: 1px solid #1d1b182e; }
  .write strong { color: var(--red); }
  .note { display: block; color: var(--ink-soft); font-size: 0.9375rem; }
  .dest { margin: 0 0 1.75rem; overflow-wrap: anywhere; }
  .dest strong { font-weight: 700; }
  form { display: flex; flex-wrap: wrap; gap: 0.75rem; }
  button {
    flex: 1 1 9rem; min-height: 3rem; padding: 0.7rem 1.25rem; font: inherit; font-weight: 700; cursor: pointer;
    border-radius: 2px; border: 2px solid var(--blue); transition: transform 140ms, background 140ms;
  }
  .allow { background: var(--blue); color: var(--paper); }
  .deny { background: transparent; color: var(--blue); }
  button:hover { transform: translateY(-1px); }
  .allow:hover { background: #1c3270; }
  .deny:hover { background: var(--paper-old); }
  button:focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
  @keyframes settle { from { opacity: 0; transform: translateY(10px); } }
  @media (prefers-reduced-motion: reduce) { main { animation: none; } button { transition: none; } button:hover { transform: none; } }
`;

export function renderConsentPage(input: ConsentPageInput): string {
  const name = escapeHtml(input.clientName);
  const scopes = input.scopes
    .map((scope) =>
      scope === 'zotero.write'
        ? `<li class="write"><strong>${escapeHtml(scopeText(scope))}</strong><span class="note">Not read-only: it can change what is in your library.</span></li>`
        : `<li>${escapeHtml(scopeText(scope))}</li>`,
    )
    .join('\n        ');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Authorize ${name}</title>
    <style>${STYLES}</style>
  </head>
  <body>
    <main>
      <h1>Allow ${name} to use your account?</h1>
      <p class="who">Signed in as ${escapeHtml(input.email)}.</p>
      <h2>This app will be able to:</h2>
      <ul>
        ${scopes}
      </ul>
      <p class="dest">Access will be sent to <strong>${escapeHtml(input.redirectHost)}</strong>.</p>
      <form method="post" action="/authorize/consent">
        <input type="hidden" name="pending" value="${escapeHtml(input.pending)}">
        <button class="allow" type="submit" name="decision" value="approve">Allow</button>
        <button class="deny" type="submit" name="decision" value="deny">Deny</button>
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
