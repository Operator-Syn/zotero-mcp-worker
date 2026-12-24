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

function page(title: string, text: string, withButton: boolean): Response {
  const button = withButton
    ? `<form method="post" action=""><button type="submit" style="font:inherit; padding:10px 16px; border:1px solid #1d1b18; background:#f4efe2; color:#1d1b18; cursor:pointer;">${escapeHtml(UNSUBSCRIBE_CONFIRM_ACTION)}</button></form>`
    : '';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0; padding:40px 16px; background:#ece6d8; color:#1d1b18; font-family:Georgia, 'Times New Roman', serif; line-height:1.6;">
<main style="max-width:560px; margin:0 auto; padding:28px; background:#fbf8f1; border:1px solid #d8d0be;">
<h1 style="margin:0 0 16px 0; font-size:23px; line-height:1.3; font-weight:600;">${escapeHtml(title)}</h1>
<p style="margin:0 0 20px 0;">${escapeHtml(text)}</p>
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
