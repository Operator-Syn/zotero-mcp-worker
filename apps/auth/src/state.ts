/**
 * Signed, short-lived values. The OAuth Google redirect carries `state`; the
 * consent form carries `pending`; Connect carries a sign-in `state` and its
 * browser session cookie. All are HMAC-SHA256 over a purpose-prefixed body, so
 * a value signed for one step cannot be replayed in another, and none stores a
 * server-side session. The Connect pair shares `connect_session` but has
 * disjoint payloads: the state carries a nonce, the cookie an account id.
 *
 * The HMAC key is the Google client secret. That secret already authenticates
 * this Worker to Google, is a Worker secret, and never leaves the deployment;
 * deriving a separate key would add an operator secret without changing what a
 * compromised isolate could do.
 */

import { decodeBase64url, encodeBase64url } from './base64url';

const encoder = new TextEncoder();

export type SigningPurpose = 'state' | 'consent' | 'connect_session';

export interface SignedEnvelope {
  /** Unix seconds after which the value is refused. */
  exp: number;
}

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

function message(purpose: SigningPurpose, body: string): Uint8Array {
  return encoder.encode(`${purpose}.${body}`);
}

export async function signValue(secret: string, purpose: SigningPurpose, payload: object): Promise<string> {
  const body = encodeBase64url(encoder.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign('HMAC', await importKey(secret), message(purpose, body));
  return `${body}.${encodeBase64url(new Uint8Array(signature))}`;
}

/** The payload only when its signature verifies, it has not expired, and it is an object. */
export async function verifyValue<T extends SignedEnvelope>(
  secret: string,
  purpose: SigningPurpose,
  value: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<T | null> {
  const parts = value.split('.');
  if (parts.length !== 2) return null;
  const body = parts[0];
  const signature = parts[1];
  if (!body || !signature) return null;

  let valid: boolean;
  try {
    valid = await crypto.subtle.verify(
      'HMAC',
      await importKey(secret),
      decodeBase64url(signature),
      message(purpose, body),
    );
  } catch {
    return null;
  }
  if (!valid) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(decodeBase64url(body)));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;

  const record = parsed as Record<string, unknown>;
  if (typeof record.exp !== 'number' || !Number.isFinite(record.exp) || record.exp <= nowSeconds) return null;
  return parsed as T;
}
