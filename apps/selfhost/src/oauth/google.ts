/**
 * Google sign-in without an SDK: the redirect, the code exchange, and the checks that make the answer trustworthy.
 *
 * This server asks Google one thing, "which verified email is this person", and only an account on the operator's
 * allow-list gets past it. The answer is trusted only after all of this holds:
 *
 * - the code was exchanged by this server, over TLS, for this client, with its secret and a PKCE verifier (so a code
 *   copied out of a browser history or a log is useless on its own);
 * - the ID token is signed RS256 by a key in Google's published key set (never `none`, never a shared-secret
 *   algorithm), with no header extension this server does not understand;
 * - it was issued by Google, for this client, to this client, is unexpired and not from the future, carries the nonce
 *   this sign-in generated, has a subject, and has an email Google says is verified.
 *
 * Every failure is a `GoogleSignInError` with a one-word `reason` for the log. The message names no secret, code or
 * token, and the page a person sees says nothing but that the sign-in failed. There is no fallback to a weaker check.
 */

import { createHash, randomBytes, timingSafeEqual, type webcrypto } from 'node:crypto';

type JsonWebKey = webcrypto.JsonWebKey;

/** What this file needs of `fetch`: a web address as text and the usual options. The global `fetch` fits. */
export type Fetcher = (input: string | Request, init?: RequestInit) => Promise<Response>;

export interface GoogleEndpoints {
  authorizeUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  /** The `iss` values Google uses. */
  issuers: readonly string[];
}

export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
  issuers: ['https://accounts.google.com', 'accounts.google.com'],
};

export type SignInFailure = 'exchange_failed' | 'bad_token' | 'bad_claims' | 'email_unverified' | 'keys_unavailable';

export class GoogleSignInError extends Error {
  constructor(
    readonly reason: SignInFailure,
    message: string,
  ) {
    super(message);
    this.name = 'GoogleSignInError';
  }
}

export interface GoogleIdentity {
  /** Google's stable identifier for the account; unlike an email address it is never reused. */
  sub: string;
  /** Lower-cased, and verified by Google. */
  email: string;
}

export interface GoogleClient {
  /** Where to send the browser. `state` is the provider library's, `nonce` and `codeChallenge` are this sign-in's. */
  authorizeUrl(input: { state: string; nonce: string; codeChallenge: string }): string;
  /** Exchanges the code and verifies what comes back. Throws `GoogleSignInError`; never returns a weaker identity. */
  completeSignIn(input: { code: string; codeVerifier: string; nonce: string }): Promise<GoogleIdentity>;
}

export interface GoogleClientOptions {
  clientId: string;
  clientSecret: string;
  /** Registered in the Google Cloud console, exactly: `<PUBLIC_BASE_URL>/oauth/google/callback`. */
  redirectUri: string;
  endpoints?: GoogleEndpoints;
  fetch?: Fetcher;
  /** Milliseconds since the epoch. */
  now?: () => number;
  /** Each request to Google gets this long. */
  timeoutMs?: number;
}

/** Random, URL-safe and unguessable: 32 bytes by default, which is 43 characters. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** The S256 PKCE challenge for a verifier (RFC 7636). */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

const RESPONSE_LIMIT_BYTES = 64 * 1024;
const ID_TOKEN_LIMIT_BYTES = 8 * 1024;
const FUTURE_ISSUE_SKEW_SECONDS = 300;
const KEYS_MIN_AGE_SECONDS = 60;
const KEYS_DEFAULT_AGE_SECONDS = 3600;
const KEYS_MAX_AGE_SECONDS = 24 * 3600;
/** A key id the cached set does not list may mean Google rotated: look again, but not more than this often. */
const UNKNOWN_KEY_REFETCH_MS = 60 * 1000;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

interface KeySet {
  keys: Map<string, JsonWebKey>;
  fetchedAt: number;
  expiresAt: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Constant-time string equality: both sides are hashed first, so length and prefix show nothing. */
function sameText(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/** The body as text, or null once it is longer than `limit` bytes. */
async function readCapped(response: Response, limit: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createGoogleClient(options: GoogleClientOptions): GoogleClient {
  const endpoints = options.endpoints ?? GOOGLE_ENDPOINTS;
  const doFetch: Fetcher = options.fetch ?? ((input, init) => fetch(input, init));
  const clock = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? 10_000;
  let keySet: KeySet | null = null;
  let loading: Promise<KeySet> | null = null;

  /** One request to Google, cut off at the timeout whether or not the fetch honours the abort, never redirected. */
  async function request(url: string, init: RequestInit, failure: () => GoogleSignInError): Promise<Response> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(failure());
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        doFetch(url, { ...init, redirect: 'error', signal: controller.signal }).catch(() => {
          throw failure();
        }),
        timedOut,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchKeys(): Promise<KeySet> {
    const failure = () => new GoogleSignInError('keys_unavailable', 'Google’s signing keys could not be fetched');
    const response = await request(
      endpoints.jwksUrl,
      { method: 'GET', headers: { accept: 'application/json' } },
      failure,
    );
    if (!response.ok) throw failure();
    const text = await readCapped(response, RESPONSE_LIMIT_BYTES);
    let body: Record<string, unknown> | null = null;
    try {
      body = text === null ? null : record(JSON.parse(text));
    } catch {
      body = null;
    }
    const listed = body !== null && Array.isArray(body.keys) ? body.keys : null;
    if (listed === null) throw failure();
    const keys = new Map<string, JsonWebKey>();
    for (const item of listed) {
      const key = record(item);
      if (key === null || key.kty !== 'RSA') continue;
      if (typeof key.kid !== 'string' || typeof key.n !== 'string' || typeof key.e !== 'string') continue;
      keys.set(key.kid, { kty: 'RSA', n: key.n, e: key.e, alg: 'RS256', ext: true });
    }
    if (keys.size === 0) throw failure();
    const maxAge = Number(/max-age=(\d+)/i.exec(response.headers.get('cache-control') ?? '')?.[1]);
    const age = Number.isFinite(maxAge) ? maxAge : KEYS_DEFAULT_AGE_SECONDS;
    const seconds = Math.min(KEYS_MAX_AGE_SECONDS, Math.max(KEYS_MIN_AGE_SECONDS, age));
    const now = clock();
    return { keys, fetchedAt: now, expiresAt: now + seconds * 1000 };
  }

  /** Concurrent sign-ins share one fetch; a failed fetch is not remembered. */
  function loadKeys(): Promise<KeySet> {
    loading ??= fetchKeys()
      .then((fresh) => {
        keySet = fresh;
        return fresh;
      })
      .finally(() => {
        loading = null;
      });
    return loading;
  }

  async function signingKey(kid: string): Promise<JsonWebKey> {
    const unknown = () => new GoogleSignInError('bad_token', 'the ID token names a key Google does not publish');
    const now = clock();
    if (keySet !== null && now < keySet.expiresAt) {
      const cached = keySet.keys.get(kid);
      if (cached !== undefined) return cached;
      if (now - keySet.fetchedAt < UNKNOWN_KEY_REFETCH_MS) throw unknown();
    }
    const found = (await loadKeys()).keys.get(kid);
    if (found === undefined) throw unknown();
    return found;
  }

  async function exchange(code: string, codeVerifier: string): Promise<string> {
    const failure = () =>
      new GoogleSignInError('exchange_failed', 'Google did not return a token for the sign-in code');
    const response = await request(
      endpoints.tokenUrl,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: options.clientId,
          client_secret: options.clientSecret,
          redirect_uri: options.redirectUri,
          code_verifier: codeVerifier,
        }).toString(),
      },
      failure,
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw failure();
    }
    const text = await readCapped(response, RESPONSE_LIMIT_BYTES);
    let idToken: unknown;
    try {
      idToken = text === null ? undefined : record(JSON.parse(text))?.id_token;
    } catch {
      idToken = undefined;
    }
    if (typeof idToken !== 'string' || idToken === '') throw failure();
    return idToken;
  }

  async function verify(idToken: string, nonce: string): Promise<GoogleIdentity> {
    const badToken = (why: string) => new GoogleSignInError('bad_token', `the ID token was refused: ${why}`);
    const badClaims = (why: string) => new GoogleSignInError('bad_claims', `the ID token was refused: ${why}`);
    if (Buffer.byteLength(idToken, 'utf8') > ID_TOKEN_LIMIT_BYTES) throw badToken('too large');
    const parts = idToken.split('.');
    const [head, body, signature] = parts;
    if (parts.length !== 3 || !head || !body || !signature) throw badToken('not three parts');
    if (![head, body, signature].every((part) => BASE64URL.test(part))) throw badToken('not base64url');

    let header: Record<string, unknown> | null;
    try {
      header = record(JSON.parse(Buffer.from(head, 'base64url').toString('utf8')));
    } catch {
      header = null;
    }
    if (header === null) throw badToken('unreadable header');
    if (header.alg !== 'RS256') throw badToken('not signed with RS256');
    if (typeof header.kid !== 'string' || header.kid === '') throw badToken('no key id');
    if (header.crit !== undefined) throw badToken('a critical header extension');

    const jwk = await signingKey(header.kid);
    let valid = false;
    try {
      const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, [
        'verify',
      ]);
      valid = await crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        key,
        Buffer.from(signature, 'base64url'),
        new TextEncoder().encode(`${head}.${body}`),
      );
    } catch {
      valid = false;
    }
    if (!valid) throw badToken('the signature does not verify');

    let claims: Record<string, unknown> | null;
    try {
      claims = record(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
    } catch {
      claims = null;
    }
    if (claims === null) throw badToken('unreadable claims');

    const now = Math.floor(clock() / 1000);
    if (typeof claims.iss !== 'string' || !endpoints.issuers.includes(claims.iss))
      throw badClaims('not issued by Google');
    const audience = claims.aud;
    if (Array.isArray(audience)) {
      if (!audience.includes(options.clientId)) throw badClaims('issued for another client');
      if (claims.azp !== options.clientId) throw badClaims('asked for by another client');
    } else if (audience !== options.clientId) {
      throw badClaims('issued for another client');
    }
    if (claims.azp !== undefined && claims.azp !== options.clientId) throw badClaims('asked for by another client');
    if (typeof claims.exp !== 'number' || claims.exp <= now) throw badClaims('expired');
    if (typeof claims.iat !== 'number' || claims.iat > now + FUTURE_ISSUE_SKEW_SECONDS)
      throw badClaims('issued in the future');
    if (typeof claims.nonce !== 'string' || claims.nonce === '' || !sameText(claims.nonce, nonce)) {
      throw badClaims('not for this sign-in');
    }
    if (typeof claims.sub !== 'string' || claims.sub === '' || claims.sub.length > 255) throw badClaims('no subject');
    const email = claims.email;
    if (typeof email !== 'string' || email.length < 3 || email.length > 254 || !email.includes('@')) {
      throw badClaims('no email address');
    }
    if (claims.email_verified !== true) {
      throw new GoogleSignInError('email_unverified', 'Google does not say this email address is verified');
    }
    return { sub: claims.sub, email: email.toLowerCase() };
  }

  return {
    authorizeUrl(input) {
      const url = new URL(endpoints.authorizeUrl);
      url.searchParams.set('client_id', options.clientId);
      url.searchParams.set('redirect_uri', options.redirectUri);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', 'openid email');
      url.searchParams.set('state', input.state);
      url.searchParams.set('nonce', input.nonce);
      url.searchParams.set('code_challenge', input.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('prompt', 'select_account');
      return url.toString();
    },
    async completeSignIn(input) {
      return verify(await exchange(input.code, input.codeVerifier), input.nonce);
    },
  };
}
