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
 * purpose. It carries a nonce and an expiry, never an account id, and cannot be
 * confused with a session id: one is signed, the other is looked up.
 *
 * An unknown, expired or malformed id is absent. There is no fallback to an
 * anonymous-but-allowed session.
 */

import { encodeBase64url } from './base64url';
import { signValue, verifyValue } from './state';

export const CONNECT_SESSION_COOKIE = 'connect_session';
export const CONNECT_SESSION_TTL_SECONDS = 30 * 60;
export const CONNECT_STATE_TTL_SECONDS = 10 * 60;

const SESSION_PREFIX = 'connect_session:';
const SESSION_ID = /^[A-Za-z0-9_-]{16,128}$/;

/** The Google redirect carries this; it is not a session. */
interface ConnectStatePayload {
  nonce: string;
  exp: number;
  /** Where to send the browser after sign-in. Already allow-listed when signed; checked again on the way back. */
  returnTo?: string;
}

interface ConnectSessionRecord {
  accountId: number;
  /** Unix seconds. KV also expires the entry; this is the value a reader checks. */
  expiresAt: number;
}

export async function signConnectState(
  secret: string,
  returnTo: string | null = null,
): Promise<{ state: string; nonce: string }> {
  const nonce = encodeBase64url(crypto.getRandomValues(new Uint8Array(16)));
  const state = await signValue(secret, 'connect_session', {
    nonce,
    exp: Math.floor(Date.now() / 1000) + CONNECT_STATE_TTL_SECONDS,
    ...(returnTo === null ? {} : { returnTo }),
  } satisfies ConnectStatePayload);
  return { state, nonce };
}

/** The nonce this sign-in generated and the return URL it carried, or null for anything that is not ours. */
export async function verifyConnectState(
  secret: string,
  value: string,
): Promise<{ nonce: string; returnTo: string | null } | null> {
  const payload = await verifyValue<ConnectStatePayload>(secret, 'connect_session', value);
  if (payload === null || typeof payload.nonce !== 'string' || payload.nonce.length === 0) return null;
  return { nonce: payload.nonce, returnTo: typeof payload.returnTo === 'string' ? payload.returnTo : null };
}

/** A fresh opaque session id, stored with the account it names for thirty minutes. */
export async function createConnectSession(kv: KVNamespace, accountId: number): Promise<string> {
  const id = encodeBase64url(crypto.getRandomValues(new Uint8Array(32)));
  const record: ConnectSessionRecord = {
    accountId,
    expiresAt: Math.floor(Date.now() / 1000) + CONNECT_SESSION_TTL_SECONDS,
  };
  await kv.put(`${SESSION_PREFIX}${id}`, JSON.stringify(record), { expirationTtl: CONNECT_SESSION_TTL_SECONDS });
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
  if (record.expiresAt <= Math.floor(Date.now() / 1000)) return null;
  return record.accountId;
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
  return `${CONNECT_SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${CONNECT_SESSION_TTL_SECONDS}${cookieDomain(issuer)}`;
}

/** The session id this request carries, or null. Not an account id; not trusted by itself. */
export function connectSessionId(request: Request): string | null {
  return readCookie(request.headers.get('cookie'), CONNECT_SESSION_COOKIE);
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
