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
 * font, no image, no script. The tokens are DESIGN.md's (the same hex values as the dashboard's `@theme` block in
 * `apps/dashboard/src/styles/app.css` and the mail palette). Neither web font is loaded, so each stack falls back to
 * the system's old-style serif and the system's handwriting face. The paper grain is an image, which the CSP forbids,
 * so the desk and the sheet are flat colour: a decoration that cannot run is absent, and the controls stay.
 */
const STYLES = `
  :root {
    --desk: #d8d1bd; --desk-deep: #c6bda3; --paper: #f8f5ec; --paper-old: #efe9d8;
    --ink: #1d1b18; --ink-soft: #4a463f; --red: #bf352b; --blue: #25408a; --marker: #ffe566;
    --serif: "Libre Caslon Text", "Iowan Old Style", "Palatino Linotype", Georgia, serif;
    --pen: "Reenie Beanie", "Segoe Print", "Bradley Hand", cursive;
    --ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1);
    --ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1);
    color-scheme: light;
  }
  * { box-sizing: border-box; }
  html { background: var(--desk); color: var(--ink); overflow-x: clip; -webkit-text-size-adjust: 100%; scrollbar-color: var(--red) var(--desk-deep); }
  ::selection { background: var(--red); color: var(--paper); }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: start center; overflow-x: clip;
    padding: clamp(1.5rem, 6vw, 4.5rem) 1.5rem; font-family: var(--serif);
    font-size: 1.0625rem; line-height: 1.7;
  }
  main {
    position: relative; width: min(100%, 34rem); background: var(--paper); rotate: -0.4deg;
    padding: clamp(1.75rem, 5vw, 2.75rem) clamp(1.5rem, 5vw, 2.5rem) clamp(2rem, 5vw, 2.75rem);
    box-shadow: 0 1px 0 rgb(0 0 0 / 0.06), 0 18px 30px -12px rgb(70 48 12 / 0.38), 0 3px 8px rgb(70 48 12 / 0.14);
    animation: settle 420ms var(--ease-out-expo) both;
  }
  main::before, main::after {
    content: ""; position: absolute; top: 0.2rem; width: 5.5rem; height: 1.7rem; pointer-events: none;
    background: rgb(255 240 168 / 0.62); box-shadow: 0 1px 3px rgb(70 48 12 / 0.22);
  }
  main::before { left: -2.1rem; rotate: -36deg; }
  main::after { right: -2.1rem; rotate: 36deg; }
  @media (max-width: 30rem) { main::before { left: -1rem; } main::after { right: -1rem; } }
  h1 {
    margin: 0 0 1.25rem; font-size: clamp(1.9rem, 4.4vw, 2.9rem); line-height: 1.05; font-weight: 700;
    letter-spacing: -0.025em; text-wrap: balance; overflow-wrap: anywhere;
  }
  p { text-wrap: pretty; }
  .who { margin: 0 0 1.75rem; color: var(--ink-soft); overflow-wrap: anywhere; }
  h2 { margin: 0 0 0.5rem; font-size: 1.3rem; line-height: 1.3; font-weight: 700; text-wrap: balance; }
  ul { margin: 0 0 1.75rem; padding: 0; list-style: none; }
  li { padding: 0.65rem 0; border-top: 1px solid rgb(29 27 24 / 0.25); }
  li:last-child { border-bottom: 1px solid rgb(29 27 24 / 0.25); }
  .write strong { color: var(--red); }
  .note { display: block; color: var(--ink-soft); font-size: 0.95rem; }
  .note span { background: var(--marker); padding: 0 0.2em; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
  .dest { margin: 0 0 2rem; overflow-wrap: anywhere; }
  .dest strong { font-weight: 700; }
  form { display: flex; flex-wrap: wrap; gap: 1.5rem; padding: 0.5rem 0.5rem 0; }
  button {
    --ink-pen: var(--red);
    position: relative; flex: 1 1 8rem; display: inline-flex; align-items: center; justify-content: center;
    padding: 0.35rem 1.5rem 0.5rem; min-height: 2.75rem; font-family: var(--pen); font-size: 2rem; line-height: 1;
    color: var(--ink-pen); background: transparent; cursor: pointer; border: 3px solid currentColor;
    border-radius: 1.9rem 1.5rem 1.7rem 1.6rem / 1.3rem 1.5rem 1.2rem 1.4rem; rotate: -2deg;
    transition: background-color 140ms ease, color 140ms ease, scale 420ms var(--ease-spring), rotate 420ms var(--ease-spring);
  }
  button::after {
    content: ""; position: absolute; inset: -7px -9px -5px -6px; border: 2px solid currentColor; opacity: 0.55;
    border-radius: 1.7rem 1.4rem 1.6rem 1.5rem / 1.2rem 1.4rem 1.1rem 1.3rem; rotate: 3deg; pointer-events: none;
    transition: inset 420ms var(--ease-spring);
  }
  .deny { --ink-pen: var(--blue); }
  button:hover { background: var(--ink-pen); color: var(--paper); scale: 1.1; rotate: 0deg; }
  button:hover::after { inset: -12px -16px -10px -12px; }
  button:active { scale: 0.9; rotate: 3deg; transition-duration: 140ms; }
  button:focus-visible { outline: 3px dashed var(--blue); outline-offset: 8px; }
  @keyframes settle { from { opacity: 0; transform: translateY(10px); } }
  @media (prefers-reduced-motion: reduce) {
    main { animation: none; }
    button, button::after { transition: none; }
    button:hover, button:active { scale: 1; rotate: -2deg; }
    button:hover::after { inset: -7px -9px -5px -6px; }
  }
`;

export function renderConsentPage(input: ConsentPageInput): string {
  const name = escapeHtml(input.clientName);
  const scopes = input.scopes
    .map((scope) =>
      scope === 'zotero.write'
        ? `<li class="write"><strong>${escapeHtml(scopeText(scope))}</strong><span class="note"><span>Not read-only: it can change what is in your library.</span></span></li>`
        : `<li>${escapeHtml(scopeText(scope))}</li>`,
    )
    .join('\n        ');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light">
    <meta name="theme-color" content="#d8d1bd">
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
