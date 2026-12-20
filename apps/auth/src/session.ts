/**
 * The browser session behind `/connect`.
 *
 * This is not the OAuth grant. A grant authenticates a client to the resource
 * server; this cookie authenticates a person browsing Connect. Its value is an
 * opaque random id and nothing else: the account it names and its expiry live
 * in `OAUTH_KV` under `connect_session:<id>`, so no Worker downstream can read
 * an account out of the cookie or forge one. The MCP Worker, which owns the key
 * endpoints, learns the account only by asking this Worker's
 * `validateConnectSession` over the Service Binding.
 *
 * The Connect sign-in `state` remains HMAC-signed under the `connect_session`
 * purpose. It names a random one-use id in `OAUTH_KV`, carries the Google nonce
 * and an expiry, and never an account id. The browser that started the sign-in
 * also holds a `connect_nonce` cookie; only its hash is stored with the state,
 * so a state minted in one browser cannot be completed in another.
 *
 * An unknown, expired, already-used or malformed id is absent. There is no
 * fallback to an anonymous-but-allowed session.
 */

import { decodeBase64url, encodeBase64url } from './base64url';
import { signValue, verifyValue } from './state';

export const CONNECT_SESSION_COOKIE = 'connect_session';
export const CONNECT_NONCE_COOKIE = 'connect_nonce';
/**
 * A session slides: every use pushes its end out to `IDLE` from now, so it ends after thirty days without use. It is
 * capped: it never outlives `MAX` from sign-in, however it is used, so a year is the longest anyone stays signed in
 * without signing in again. The cookie's `Max-Age` is `MAX` and the KV record decides what is actually live, which is
 * why no response has to re-issue the cookie to renew it. `RENEW_STEP` bounds the writes: a renewal that would move
 * the end by less than a day is skipped, because the dashboard validates the session on every poll.
 */
export const CONNECT_SESSION_IDLE_SECONDS = 30 * 24 * 60 * 60;
export const CONNECT_SESSION_MAX_SECONDS = 365 * 24 * 60 * 60;
export const CONNECT_SESSION_RENEW_STEP_SECONDS = 24 * 60 * 60;
export const CONNECT_STATE_TTL_SECONDS = 10 * 60;

const SESSION_PREFIX = 'connect_session:';
const STATE_PREFIX = 'connect_state:';
const SESSION_ID = /^[A-Za-z0-9_-]{16,128}$/;
const STATE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const encoder = new TextEncoder();

/** The Google redirect carries this; it is not a session. */
interface ConnectStatePayload {
  /** Names `connect_state:<id>` in `OAUTH_KV`; the first callback consumes it. */
  id: string;
  /** Sent to Google; the ID token must echo it. */
  nonce: string;
  exp: number;
}

/**
 * The one-use record behind a signed state. It holds where to land and the hash
 * of the browser nonce, never the nonce itself.
 */
interface ConnectStateRecord {
  returnTo: string | null;
  nonceHash: string;
  /** Unix seconds. KV also expires the entry; this is the value a reader checks. */
  expiresAt: number;
}

interface ConnectSessionRecord {
  accountId: number;
  /** Unix seconds. KV also expires the entry; this is the value a reader checks. It moves forward as the session is used. */
  expiresAt: number;
  /** Unix seconds of the sign-in. Never changes: the cap is measured from here. Absent on a record written before sliding. */
  signedInAt?: number;
}

/**
 * A fresh signed state, its Google nonce, and the nonce the browser must send
 * back. The KV record is one-use: the first callback deletes it, so a second
 * callback carrying the same state finds nothing.
 */
export async function createConnectState(
  kv: KVNamespace,
  secret: string,
  returnTo: string | null = null,
): Promise<{ state: string; nonce: string; browserNonce: string }> {
  const id = randomToken(32);
  const nonce = randomToken(16);
  const browserNonce = randomToken(32);
  const expiresAt = Math.floor(Date.now() / 1000) + CONNECT_STATE_TTL_SECONDS;
  const record: ConnectStateRecord = {
    returnTo,
    nonceHash: encodeBase64url(await hashTokenBytes(browserNonce)),
    expiresAt,
  };
  await kv.put(`${STATE_PREFIX}${id}`, JSON.stringify(record), { expirationTtl: CONNECT_STATE_TTL_SECONDS });

  const state = await signValue(secret, 'connect_session', {
    id,
    nonce,
    exp: expiresAt,
  } satisfies ConnectStatePayload);
  return { state, nonce, browserNonce };
}

/** The id and Google nonce a signed state carries, or null for anything that is not ours. */
export async function verifyConnectState(secret: string, value: string): Promise<{ id: string; nonce: string } | null> {
  const payload = await verifyValue<ConnectStatePayload>(secret, 'connect_session', value);
  if (payload === null) return null;
  if (typeof payload.id !== 'string' || !STATE_ID.test(payload.id)) return null;
  if (typeof payload.nonce !== 'string' || payload.nonce.length === 0) return null;
  return { id: payload.id, nonce: payload.nonce };
}

/**
 * The state's one-use record, removed before it is judged. A missing, expired or
 * malformed record and a missing or foreign browser nonce are all null, so the
 * caller refuses without an account write or a session.
 */
export async function consumeConnectState(
  kv: KVNamespace,
  id: string,
  browserNonce: string | null,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ returnTo: string | null } | null> {
  const key = `${STATE_PREFIX}${id}`;
  const raw = await kv.get(key);
  // Before anything is judged: a replay finds nothing, whatever else it carries.
  await kv.delete(key);
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  const returnTo = record.returnTo;
  if (returnTo !== null && typeof returnTo !== 'string') return null;
  if (typeof record.nonceHash !== 'string' || record.nonceHash.length === 0) return null;
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) return null;
  if (record.expiresAt <= nowSeconds) return null;
  if (browserNonce === null) return null;

  let expected: Uint8Array;
  try {
    expected = decodeBase64url(record.nonceHash);
  } catch {
    return null;
  }
  const actual = await hashTokenBytes(browserNonce);
  if (expected.byteLength !== actual.byteLength) return null;
  if (!crypto.subtle.timingSafeEqual(expected, actual)) return null;

  return { returnTo };
}

/**
 * The cookie the sign-in sets so only the browser that minted the state can
 * complete it. Host-only and scoped to `/connect`: the key endpoints never see
 * it, and no sibling origin receives it.
 */
export function connectNonceCookie(value: string): string {
  return `${CONNECT_NONCE_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/connect; Max-Age=${CONNECT_STATE_TTL_SECONDS}`;
}

/** The browser nonce this request carries, or null. Its hash, never the value, is in the state record. */
export function connectNonce(request: Request): string | null {
  return readCookie(request.headers.get('cookie'), CONNECT_NONCE_COOKIE);
}

/** A fresh opaque session id, stored with the account it names for thirty days, renewed as it is used up to a year. */
export async function createConnectSession(kv: KVNamespace, accountId: number): Promise<string> {
  const id = encodeBase64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Math.floor(Date.now() / 1000);
  const record: ConnectSessionRecord = { accountId, expiresAt: now + CONNECT_SESSION_IDLE_SECONDS, signedInAt: now };
  await kv.put(`${SESSION_PREFIX}${id}`, JSON.stringify(record), { expirationTtl: CONNECT_SESSION_IDLE_SECONDS });
  return id;
}

/** The account a live session id names, or null. Any failure is absent, never a fallback. */
export async function connectSessionAccountId(kv: KVNamespace, sessionId: string): Promise<number | null> {
  if (!SESSION_ID.test(sessionId)) return null;
  const raw = await kv.get(`${SESSION_PREFIX}${sessionId}`);
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  if (typeof record.accountId !== 'number' || !Number.isSafeInteger(record.accountId) || record.accountId < 1) {
    return null;
  }
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) return null;
  const now = Math.floor(Date.now() / 1000);
  if (record.expiresAt <= now) return null;
  await renewConnectSession(kv, sessionId, record.accountId, record.expiresAt, record.signedInAt, now);
  return record.accountId;
}

/**
 * Slide a live session's end forward, never past `MAX` from sign-in. Only a session that is live is renewed (the caller
 * has already refused a lapsed one), a record with no sign-in time is left to run out as it was written, and a move of
 * less than `RENEW_STEP` is skipped so a poll is not a KV write. A failed write is not a failed sign-in: the session
 * is still valid until its current end, so the error is swallowed and the next request tries again.
 */
async function renewConnectSession(
  kv: KVNamespace,
  sessionId: string,
  accountId: number,
  expiresAt: number,
  signedInAt: unknown,
  now: number,
): Promise<void> {
  if (typeof signedInAt !== 'number' || !Number.isFinite(signedInAt)) return;
  const renewed = Math.min(now + CONNECT_SESSION_IDLE_SECONDS, signedInAt + CONNECT_SESSION_MAX_SECONDS);
  if (renewed - expiresAt < CONNECT_SESSION_RENEW_STEP_SECONDS) return;
  const record: ConnectSessionRecord = { accountId, expiresAt: renewed, signedInAt };
  try {
    await kv.put(`${SESSION_PREFIX}${sessionId}`, JSON.stringify(record), { expirationTtl: renewed - now });
  } catch {
    // Still valid until `expiresAt`; the next validation retries.
  }
}

/**
 * End a session: delete its record, so the id stops naming an account at once instead of when its idle window or its year runs
 * out. A malformed or unknown id is a no-op, never an error: signing out twice, or with a cookie that already lapsed,
 * is the same successful outcome.
 */
export async function endConnectSession(kv: KVNamespace, sessionId: string): Promise<void> {
  if (!SESSION_ID.test(sessionId)) return;
  await kv.delete(`${SESSION_PREFIX}${sessionId}`);
}

/**
 * The cookie must reach the MCP origin, where the key endpoints live. In
 * production that is a sibling hostname (`auth.syn-forge.com` and
 * `zotero-mcp.syn-forge.com`), so it is scoped to the registrable domain; a
 * host-only cookie set by the authorization Worker would never be sent there.
 * Local development leaves `Domain` unset on purpose: cookies ignore the port,
 * so `127.0.0.1:8788` and `127.0.0.1:8787` already share one jar, and browsers
 * reject an explicit domain for an IP literal.
 */
export function sessionCookie(issuer: string, value: string): string {
  return `${CONNECT_SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${CONNECT_SESSION_MAX_SECONDS}${cookieDomain(issuer)}`;
}

function randomToken(bytes: number): string {
  return encodeBase64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function hashTokenBytes(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

function cookieDomain(issuer: string): string {
  const { hostname } = new URL(issuer);
  return hostname === 'syn-forge.com' || hostname.endsWith('.syn-forge.com') ? '; Domain=syn-forge.com' : '';
}

function readCookie(header: string | null, name: string): string | null {
  if (header === null || header === '') return null;
  for (const part of header.split(';')) {
    const equals = part.indexOf('=');
    if (equals === -1) continue;
    if (part.slice(0, equals).trim() !== name) continue;
    const value = part.slice(equals + 1).trim();
    return value === '' ? null : value;
  }
  return null;
}
