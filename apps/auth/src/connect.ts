/**
 * The Connect sign-in: a person signs in with Google and this Worker gives
 * their browser an opaque session id.
 *
 * This Worker never sees, stores, encrypts or decrypts a Zotero key. The three
 * key endpoints live in the MCP Worker, which holds `ZOTERO_KEYRING`; that
 * Worker learns whose session a cookie names by calling
 * `validateConnectSession` over the Service Binding.
 *
 * The session cookie carries a random id only. The account and expiry are a
 * `connect_session:<id>` record in `OAUTH_KV`, so the value the MCP origin
 * receives cannot be read, altered or forged into an account.
 */

import {
  AccountsRepository,
  dashboardOrigins,
  dashboardPreflight,
  dashboardReturnUrl,
  withDashboardCors,
} from '@zmcp/core';
import { exchangeGoogleCode, GOOGLE_ISSUER, GoogleAuthError, googleAuthorizeUrl, verifyGoogleIdToken } from './google';
import {
  connectNonce,
  connectNonceCookie,
  consumeConnectState,
  createConnectSession,
  createConnectState,
  type SessionStores,
  SessionStoreUnavailable,
  sessionCookie,
  verifyConnectState,
} from './session';
import { sendWelcome } from './welcome';

function textResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** Both stores a sign-in may use: KV first, D1 when KV refuses. */
function sessionStores(env: Env): SessionStores {
  return { kv: env.OAUTH_KV, db: env.DB };
}

/** The sign-in could not reach either store. It is a retry, not a refusal, so it is `503` and not `400`. */
function storesUnavailable(): Response {
  return new Response('Sign-in is briefly unavailable. Try again in a few seconds.', {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '5' },
  });
}

function methodNotAllowed(allow: string): Response {
  return new Response('Method not allowed', {
    status: 405,
    headers: { allow, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function redirect(location: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 302,
    headers: { location, 'cache-control': 'no-store', ...extraHeaders },
  });
}

/** One limiter check: a binding and the key (client, or a shared route key) it counts under. */
export interface RateLimitCheck {
  limiter: RateLimit;
  key: string;
}

/**
 * True when any of the edge rate limiters refuses its key (issue #375). The rate limit binding counts
 * outside KV, so an anonymous route can be bounded without spending the write quota it protects.
 * The first refusal stops the loop, so a denied request does not also consume the shared backstop.
 */
export async function rateLimitExceeded(checks: RateLimitCheck[]): Promise<boolean> {
  for (const check of checks) {
    const { success } = await check.limiter.limit({ key: check.key });
    if (!success) return true;
  }
  return false;
}

const RATE_LIMIT_RETRY_AFTER = '60';

/** The client identity an anonymous route is rate limited on: Cloudflare's connecting IP, or `local` off-edge. */
export function rateLimitClientKey(request: Request): string {
  return request.headers.get('cf-connecting-ip') ?? 'local';
}

/** `429` with `Retry-After`, for a refused anonymous request; it has written nothing. */
export function rateLimitedResponse(message: string): Response {
  return new Response(message, {
    status: 429,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': RATE_LIMIT_RETRY_AFTER,
    },
  });
}

function sessionSecret(env: Env): string {
  if (!env.GOOGLE_CLIENT_SECRET) throw new Error('GOOGLE_CLIENT_SECRET is not configured');
  return env.GOOGLE_CLIENT_SECRET;
}

function connectCallbackUri(env: Env): string {
  return new URL('/connect/callback', env.ISSUER).toString();
}

/**
 * The dashboard's own Connect page: the only place a completed sign-in lands
 * when no allow-listed return URL rode through the state. This Worker no longer
 * serves a page, and `/connect` here is a 404, so the origin comes from the
 * shared allow-list rather than a second literal.
 */
function dashboardConnectUrl(env: Env): string {
  const origin = dashboardOrigins(env.ISSUER)[0];
  if (origin === undefined) throw new Error('No dashboard origin is configured for this issuer');
  return new URL('/connect', origin).toString();
}

async function handleSignIn(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  // Anonymous sign-in writes one `connect_state:<id>` record per request. The edge limiters bound
  // that write without using KV: per client, plus the shared sign-in backstop (issue #375).
  if (
    await rateLimitExceeded([
      { limiter: env.AUTH_SIGNIN_RATE_LIMIT, key: rateLimitClientKey(request) },
      { limiter: env.AUTH_ABUSE_RATE_LIMIT, key: 'signin:backstop' },
    ])
  ) {
    return rateLimitedResponse('Too many sign-in attempts. Try again in a minute.');
  }

  // `return` is followed only when it lies on an allowed dashboard origin; anything else is ignored, not
  // rejected, so a stale or hostile link still signs the person in and lands them on the dashboard's Connect
  // page. Following an arbitrary URL here would make this route an open redirect behind a real Google sign-in.
  const returnTo = dashboardReturnUrl(new URL(request.url).searchParams.get('return'), env.ISSUER);
  const { state, nonce, browserNonce } = await createConnectState(sessionStores(env), sessionSecret(env), returnTo);
  return redirect(
    googleAuthorizeUrl({
      clientId: env.GOOGLE_CLIENT_ID,
      redirectUri: connectCallbackUri(env),
      state,
      nonce,
    }),
    { 'set-cookie': connectNonceCookie(browserNonce) },
  );
}

async function handleCallback(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  const url = new URL(request.url);
  const stateParam = url.searchParams.get('state');
  if (!stateParam) return textResponse(400, 'The sign-in callback carried no state. Start again.');

  const verified = await verifyConnectState(sessionSecret(env), stateParam);
  if (verified === null) return textResponse(400, 'This sign-in could not be verified. Start again.');

  // One use and one browser: the record is deleted before anything else, and only the browser
  // holding the matching `connect_nonce` cookie gets past this point. A replay or another browser finds nothing.
  const consumed = await consumeConnectState(sessionStores(env), verified.id, connectNonce(request));
  if (consumed === null) return textResponse(400, 'This sign-in could not be verified. Start again.');

  if (url.searchParams.has('error')) return textResponse(400, 'Sign-in was cancelled.');

  const code = url.searchParams.get('code');
  if (!code) return textResponse(400, 'The sign-in callback carried no code. Start again.');

  let identity: { subject: string; email: string };
  try {
    const idToken = await exchangeGoogleCode({
      code,
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      redirectUri: connectCallbackUri(env),
    });
    identity = await verifyGoogleIdToken({
      idToken,
      clientId: env.GOOGLE_CLIENT_ID,
      nonce: verified.nonce,
    });
  } catch (error) {
    if (error instanceof GoogleAuthError) return textResponse(400, error.message);
    throw error;
  }

  const account = await new AccountsRepository(env.DB).upsertAccount({
    authIssuer: GOOGLE_ISSUER,
    authSubject: identity.subject,
    email: identity.email,
  });
  // The first sign-in of an account sends the welcome; a returning one answers `duplicate` (issue #249).
  await sendWelcome(env, account, account.email ?? identity.email);

  const sessionId = await createConnectSession(sessionStores(env), account.id, account.deletionRequestedAt !== null);
  // Checked again: the record was written after allow-listing, but it is the allow-list, not the signature,
  // that authorizes a redirect.
  const destination = dashboardReturnUrl(consumed.returnTo, env.ISSUER) ?? dashboardConnectUrl(env);
  return redirect(destination, {
    'set-cookie': sessionCookie(env.ISSUER, sessionId),
    'referrer-policy': 'no-referrer',
  });
}

/** Run a sign-in step, answering `503` with `Retry-After` when neither KV nor D1 could be used. Anything else throws on. */
async function withStores(step: () => Promise<Response>): Promise<Response> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof SessionStoreUnavailable) return storesUnavailable();
    throw error;
  }
}

/**
 * The `/connect` routes. The key endpoints belong to the MCP Worker.
 *
 * This Worker no longer renders a Connect page and `/connect` is not a route:
 * the dashboard owns that page. A request for it is `404`. The answer still goes
 * through `withDashboardCors` (and the dashboard origin's `OPTIONS` preflight is
 * still answered) so a stale dashboard bundle reads the refusal instead of an
 * opaque CORS failure; no other origin gets a CORS header. The sign-in and
 * callback routes are browser navigations, never fetches, and carry none.
 */
export async function handleConnect(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  switch (pathname) {
    case '/connect': {
      const preflight = dashboardPreflight(request, env.ISSUER, 'GET, OPTIONS');
      if (preflight !== null) return preflight;
      return withDashboardCors(request, textResponse(404, 'Not found'), env.ISSUER);
    }
    case '/connect/signin':
      return withStores(() => handleSignIn(request, env));
    case '/connect/callback':
      return withStores(() => handleCallback(request, env));
    default:
      return textResponse(404, 'Not found');
  }
}
