/**
 * The browser session behind `/connect`.
 *
 * This is not the OAuth grant. A grant authenticates a client to the resource
 * server; this cookie authenticates a person browsing the Connect page, and it
 * carries one number: the account id. It is signed with the same HMAC
 * primitives as the OAuth `state` and the consent `pending` value, under the
 * `connect_session` purpose, so none of the three can be replayed as another.
 * The Connect sign-in state and this cookie share that purpose but have
 * disjoint payloads: one carries a nonce, the other the account id.
 *
 * A value that does not verify, has expired, or is missing the expected shape
 * is absent. There is no fallback to an anonymous-but-allowed session.
 */

import { encodeBase64url } from './base64url';
import { signValue, verifyValue } from './state';

export const CONNECT_SESSION_COOKIE = 'connect_session';
export const CONNECT_SESSION_TTL_SECONDS = 30 * 60;
export const CONNECT_STATE_TTL_SECONDS = 10 * 60;

/** The Google redirect carries this; it is not a session. */
interface ConnectStatePayload {
  nonce: string;
  exp: number;
}

/** The cookie payload. The account id and the expiry are everything. */
interface ConnectSessionPayload {
  accountId: number;
  exp: number;
}

export async function signConnectState(secret: string): Promise<{ state: string; nonce: string }> {
  const nonce = encodeBase64url(crypto.getRandomValues(new Uint8Array(16)));
  const state = await signValue(secret, 'connect_session', {
    nonce,
    exp: Math.floor(Date.now() / 1000) + CONNECT_STATE_TTL_SECONDS,
  } satisfies ConnectStatePayload);
  return { state, nonce };
}

/** The nonce this sign-in generated, or null for anything that is not ours. */
export async function verifyConnectState(secret: string, value: string): Promise<string | null> {
  const payload = await verifyValue<ConnectStatePayload>(secret, 'connect_session', value);
  if (payload === null || typeof payload.nonce !== 'string' || payload.nonce.length === 0) return null;
  return payload.nonce;
}

export async function createSessionValue(secret: string, accountId: number): Promise<string> {
  return signValue(secret, 'connect_session', {
    accountId,
    exp: Math.floor(Date.now() / 1000) + CONNECT_SESSION_TTL_SECONDS,
  } satisfies ConnectSessionPayload);
}

/** The account id, or null. Any failure is an absent cookie, never a fallback. */
export async function sessionAccountId(request: Request, secret: string): Promise<number | null> {
  const value = readCookie(request.headers.get('cookie'), CONNECT_SESSION_COOKIE);
  if (value === null) return null;
  const payload = await verifyValue<ConnectSessionPayload>(secret, 'connect_session', value);
  if (payload === null) return null;
  if (typeof payload.accountId !== 'number' || !Number.isSafeInteger(payload.accountId) || payload.accountId < 1) {
    return null;
  }
  return payload.accountId;
}

export function sessionCookie(value: string): string {
  return `${CONNECT_SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/connect; Max-Age=${CONNECT_SESSION_TTL_SECONDS}`;
}

export function clearedSessionCookie(): string {
  return `${CONNECT_SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/connect; Max-Age=0`;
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
