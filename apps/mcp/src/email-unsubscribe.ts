/**
 * The sessionless removal path a non-transactional message's footer links to (issue #136).
 *
 * `GET /email/unsubscribe/<token>` shows one sentence and a single button; `POST` to the same URL
 * ends one class of mail for the one address the token names. No session, no bearer, no tenant, no
 * script. A token minted by the mailer is `zmcpu_` plus 256 random bits; only its SHA-256 is stored
 * in `email_unsubscribe_tokens`, so a copy of the database cannot be turned back into a working link.
 *
 * **It is not an oracle for an address.** A valid token, an unknown token and a token that already
 * ended its class answer the same page and the same status, and the page never names the address.
 * The route reads the token from the path, hashes it, and looks that hash up; an unknown hash is
 * simply nothing to change. A database fault is the one separate answer: `503` with `Retry-After`,
 * because the removal did not happen and the reader should try again, and it names no address.
 *
 * The token itself is never logged, echoed or written into the page. The wording the confirmation
 * page shows is the same constant the withdrawal record stores as `shown_text`, so the record says
 * exactly what the person read when they pressed the button.
 */

import {
  EmailConsentRepository,
  UNSUBSCRIBE_CONFIRM_ACTION,
  UNSUBSCRIBE_CONFIRM_TEXT,
  UNSUBSCRIBE_DONE_TEXT,
  UNSUBSCRIBE_DONE_TITLE,
  UNSUBSCRIBE_PATH,
  unsubscribeTokenHash,
} from '@zmcp/core';

/** A real token is 49 characters; anything longer is not one and is treated as an unknown token. */
const MAX_TOKEN_LENGTH = 200;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * The page's whole stylesheet. The tokens are DESIGN.md's, as hex because the page is one document with no build
 * step. It loads no font, so each stack falls back to the system's old-style serif and handwriting face; the paper
 * grain is an image and is left out, so the desk and the sheet are flat colour. No script.
 */
const STYLES = `
  :root {
    --desk: #d8d1bd; --desk-deep: #c6bda3; --paper: #f8f5ec; --ink: #1d1b18; --red: #bf352b; --blue: #25408a;
    --serif: "Libre Caslon Text", "Iowan Old Style", "Palatino Linotype", Georgia, serif;
    --pen: "Reenie Beanie", "Segoe Print", "Bradley Hand", cursive;
    --ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1);
    --ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1);
    color-scheme: light;
  }
  * { box-sizing: border-box; }
  html { background: var(--desk); color: var(--ink); overflow-x: clip; -webkit-text-size-adjust: 100%; scrollbar-color: var(--red) var(--desk-deep); }
  ::selection { background: var(--red); color: var(--paper); }
  body { margin: 0; min-height: 100vh; padding: clamp(1.5rem, 6vw, 4rem) 1.5rem; overflow-x: clip; font-family: var(--serif); font-size: 1.0625rem; line-height: 1.7; }
  main {
    position: relative; max-width: 560px; margin: 0 auto; background: var(--paper); rotate: -0.4deg;
    padding: clamp(1.75rem, 5vw, 2.5rem) clamp(1.5rem, 5vw, 2.5rem) clamp(2rem, 5vw, 2.5rem);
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
  h1 { margin: 0 0 1rem; font-size: clamp(1.9rem, 4.4vw, 2.9rem); line-height: 1.05; font-weight: 700; letter-spacing: -0.025em; text-wrap: balance; overflow-wrap: anywhere; }
  p { margin: 0 0 1.5rem; text-wrap: pretty; }
  p:last-child { margin-bottom: 0; }
  form { margin: 0; padding: 0.5rem 0.5rem 0.25rem; }
  button {
    position: relative; display: inline-flex; align-items: center; justify-content: center; min-height: 2.75rem;
    padding: 0.35rem 1.5rem 0.5rem; font-family: var(--pen); font-size: 2rem; line-height: 1; color: var(--red);
    background: transparent; cursor: pointer; border: 3px solid currentColor;
    border-radius: 1.9rem 1.5rem 1.7rem 1.6rem / 1.3rem 1.5rem 1.2rem 1.4rem; rotate: -2deg;
    transition: background-color 140ms ease, color 140ms ease, scale 420ms var(--ease-spring), rotate 420ms var(--ease-spring);
  }
  button::after {
    content: ""; position: absolute; inset: -7px -9px -5px -6px; border: 2px solid currentColor; opacity: 0.55;
    border-radius: 1.7rem 1.4rem 1.6rem 1.5rem / 1.2rem 1.4rem 1.1rem 1.3rem; rotate: 3deg; pointer-events: none;
    transition: inset 420ms var(--ease-spring);
  }
  button:hover { background: var(--red); color: var(--paper); scale: 1.1; rotate: 0deg; }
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

/**
 * The page may not be framed, so nobody can lay a transparent frame over the one button and have the reader press it.
 * The policy names only what the page uses: its inline `<style>` and its own form post. Every response carries it,
 * including the 405 and 503 plain-text answers, so no path is the exception.
 */
const ANTI_FRAMING_HEADERS = {
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
} as const;

function page(title: string, text: string, withButton: boolean): Response {
  const button = withButton
    ? `<form method="post" action=""><button type="submit">${escapeHtml(UNSUBSCRIBE_CONFIRM_ACTION)}</button></form>`
    : '';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="theme-color" content="#d8d1bd">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(text)}</p>
${button}
</main>
</body>
</html>
`;
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...ANTI_FRAMING_HEADERS,
    },
  });
}

function confirmation(): Response {
  return page('Stop these emails', UNSUBSCRIBE_CONFIRM_TEXT, true);
}

function done(): Response {
  return page(UNSUBSCRIBE_DONE_TITLE, UNSUBSCRIBE_DONE_TEXT, false);
}

function unavailable(): Response {
  return new Response('Try again in a few seconds.', {
    status: 503,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': '5',
      ...ANTI_FRAMING_HEADERS,
    },
  });
}

/** `GET` shows the confirmation page; `POST` performs the withdrawal; anything else is `405`. */
export async function handleEmailUnsubscribe(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response('Method not allowed', {
      status: 405,
      headers: {
        allow: 'GET, POST',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        ...ANTI_FRAMING_HEADERS,
      },
    });
  }

  if (request.method === 'GET') return confirmation();

  const token = new URL(request.url).pathname.slice(UNSUBSCRIBE_PATH.length);
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return done();

  let tokenHash: string;
  try {
    tokenHash = await unsubscribeTokenHash(token);
  } catch (error) {
    console.error('email unsubscribe: could not hash the token', error);
    return unavailable();
  }

  let row: Awaited<ReturnType<EmailConsentRepository['findToken']>>;
  try {
    row = await new EmailConsentRepository(env.DB).findToken(tokenHash);
  } catch (error) {
    console.error('email unsubscribe: could not look up the token', error);
    return unavailable();
  }

  if (row !== null) {
    try {
      const consent = new EmailConsentRepository(env.DB);
      const existing = await consent.find(row.address, row.mailClass);
      if (existing === null) {
        await consent.record({
          address: row.address,
          mailClass: row.mailClass,
          decision: 'withdrawn',
          at: Date.now(),
          shownText: UNSUBSCRIBE_CONFIRM_TEXT,
        });
      } else if (existing.decision === 'granted') {
        await consent.withdraw({
          address: row.address,
          mailClass: row.mailClass,
          at: Date.now(),
          shownText: UNSUBSCRIBE_CONFIRM_TEXT,
        });
      }
    } catch (error) {
      console.error('email unsubscribe: could not record the withdrawal', error);
      return unavailable();
    }
  }

  return done();
}
