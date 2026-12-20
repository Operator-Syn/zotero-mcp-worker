/**
 * Google sign-in without an SDK: the authorization redirect, the code exchange,
 * and local verification of the returned ID token.
 *
 * The token is checked against Google's JWKS and then against the claims that
 * make it ours: issuer, audience (our client id), expiry, and the nonce this
 * sign-in generated. A token minted for another client is refused here, so a
 * callback can never create an account for a different application's user.
 */

import { decodeBase64url } from './base64url';

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

export const GOOGLE_ISSUER = 'https://accounts.google.com';
const GOOGLE_ISSUERS = new Set([GOOGLE_ISSUER, 'accounts.google.com']);

const encoder = new TextEncoder();

export class GoogleAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleAuthError';
  }
}

export interface GoogleIdentity {
  subject: string;
  email: string;
}

export function googleAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
}): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email');
  url.searchParams.set('state', input.state);
  url.searchParams.set('nonce', input.nonce);
  url.searchParams.set('access_type', 'online');
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

/** Exchanges a one-use authorization code for the ID token it was issued with. */
export async function exchangeGoogleCode(input: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}): Promise<string> {
  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: input.code,
        client_id: input.clientId,
        client_secret: input.clientSecret,
        redirect_uri: input.redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
    });
  } catch {
    throw new GoogleAuthError('Google’s token endpoint could not be reached.');
  }
  if (!response.ok) throw new GoogleAuthError(`Google refused the sign-in code (${response.status}).`);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new GoogleAuthError('Google returned an unreadable token response.');
  }
  const idToken = asRecord(body)?.id_token;
  if (typeof idToken !== 'string' || idToken.length === 0) {
    throw new GoogleAuthError('Google returned no ID token.');
  }
  return idToken;
}

/** A JSON object, or null; the boundary for every parsed JSON document here. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

/** A Google signing key: an RSA JWK, with the key id the token header names. */
type SigningKey = JsonWebKey & { kid?: string };

/** The members `crypto.subtle.importKey` needs from an RSA public key. */
function isRsaJwk(key: unknown): key is SigningKey {
  if (typeof key !== 'object' || key === null) return false;
  if (!('kty' in key) || key.kty !== 'RSA') return false;
  return 'n' in key && typeof key.n === 'string' && 'e' in key && typeof key.e === 'string';
}

async function fetchSigningKeys(): Promise<SigningKey[]> {
  let response: Response;
  try {
    response = await fetch(JWKS_URL);
  } catch {
    throw new GoogleAuthError('Google’s signing keys could not be reached.');
  }
  if (!response.ok) throw new GoogleAuthError(`Google's signing keys are unavailable (${response.status}).`);

  let body: Record<string, unknown> | null;
  try {
    body = asRecord(await response.json());
  } catch {
    throw new GoogleAuthError('Google published unreadable signing keys.');
  }
  if (body === null || !Array.isArray(body.keys)) throw new GoogleAuthError('Google published no signing keys.');
  return body.keys.filter(isRsaJwk);
}

/**
 * Verifies the signature and every claim that binds the token to this sign-in,
 * then returns the Google subject and email. Throws GoogleAuthError on any
 * mismatch; a caller never falls back to an anonymous identity.
 */
export async function verifyGoogleIdToken(input: {
  idToken: string;
  clientId: string;
  nonce: string;
  nowSeconds?: number;
}): Promise<GoogleIdentity> {
  const parts = input.idToken.split('.');
  if (parts.length !== 3) throw new GoogleAuthError('Google returned a malformed ID token.');
  const headerPart = parts[0];
  const claimsPart = parts[1];
  const signaturePart = parts[2];
  if (!headerPart || !claimsPart || !signaturePart) throw new GoogleAuthError('Google returned a malformed ID token.');

  let header: Record<string, unknown> | null;
  try {
    header = asRecord(JSON.parse(new TextDecoder().decode(decodeBase64url(headerPart))));
  } catch {
    throw new GoogleAuthError('Google returned a malformed ID token.');
  }
  if (header === null) throw new GoogleAuthError('Google returned a malformed ID token.');
  if (header.alg !== 'RS256') throw new GoogleAuthError('The ID token is not signed with RS256.');
  if (typeof header.kid !== 'string' || header.kid.length === 0) {
    throw new GoogleAuthError('The ID token names no signing key.');
  }

  const jwk = (await fetchSigningKeys()).find((key) => key.kid === header.kid);
  if (!jwk) throw new GoogleAuthError('The ID token was signed by an unknown key.');

  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  } catch {
    throw new GoogleAuthError('The ID token signing key could not be loaded.');
  }

  let verified: boolean;
  try {
    verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      decodeBase64url(signaturePart),
      encoder.encode(`${headerPart}.${claimsPart}`),
    );
  } catch {
    throw new GoogleAuthError('The ID token signature is malformed.');
  }
  if (!verified) throw new GoogleAuthError('The ID token signature does not verify.');

  let claims: Record<string, unknown> | null;
  try {
    claims = asRecord(JSON.parse(new TextDecoder().decode(decodeBase64url(claimsPart))));
  } catch {
    throw new GoogleAuthError('Google returned a malformed ID token.');
  }
  if (claims === null) throw new GoogleAuthError('Google returned a malformed ID token.');

  if (typeof claims.iss !== 'string' || !GOOGLE_ISSUERS.has(claims.iss)) {
    throw new GoogleAuthError('The ID token was not issued by Google.');
  }
  if (claims.aud !== input.clientId) throw new GoogleAuthError('The ID token was issued for another client.');
  if (claims.nonce !== input.nonce) throw new GoogleAuthError('The ID token does not match this sign-in.');
  if (typeof claims.exp !== 'number' || claims.exp <= (input.nowSeconds ?? Math.floor(Date.now() / 1000))) {
    throw new GoogleAuthError('The ID token has expired.');
  }
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
    throw new GoogleAuthError('The ID token carries no subject.');
  }
  if (typeof claims.email !== 'string' || claims.email.length === 0) {
    throw new GoogleAuthError('The ID token carries no email address.');
  }

  return { subject: claims.sub, email: claims.email };
}
