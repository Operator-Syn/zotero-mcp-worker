/**
 * Request authentication: the one seam.
 *
 * The server asks an `Authenticator` one question per request and acts only on its answer, so a different way of
 * proving who is calling (Google sign-in with OAuth, issue #358) is a new `Authenticator` handed to `createHandler`,
 * not a rewrite of the request path. What a decision may carry is deliberately small: allowed, or a challenge for the
 * `WWW-Authenticate` header. It names no user and no library, because this server serves one person's key.
 *
 * The bearer implementation compares in constant time. It follows `tokensMatch` in `apps/mcp/src/principal.ts`:
 * hash both sides to 32 bytes first, so neither the length nor a matching prefix of the real token can be measured,
 * then compare the digests without an early exit. The fold is `crypto.timingSafeEqual` instead of a hand-written loop.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

export type AuthDecision = { allowed: true } | { allowed: false; challenge: string };

export interface Authenticator {
  authenticate(request: Request): Promise<AuthDecision>;
}

const BEARER = /^Bearer[ \t]+(\S+)[ \t]*$/i;
/** A longer credential is refused unread: no token this server issues is near it. */
const MAX_PRESENTED_LENGTH = 4096;
const CHALLENGE = 'Bearer realm="eisora"';

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time equality of two secrets of any length. */
export function secretsMatch(presented: string, expected: string): boolean {
  return timingSafeEqual(digest(presented), digest(expected));
}

/** Accepts exactly one secret, in `Authorization: Bearer <secret>`. No query-string or alternative header form. */
export function bearerAuthenticator(token: string): Authenticator {
  const expected = digest(token);
  return {
    async authenticate(request) {
      const header = request.headers.get('authorization') ?? '';
      const presented = BEARER.exec(header)?.[1] ?? '';
      // The digest is taken even when nothing usable arrived, so a missing header costs the same as a wrong one.
      const matched = timingSafeEqual(digest(presented), expected);
      const usable = presented !== '' && presented.length <= MAX_PRESENTED_LENGTH;
      return matched && usable ? { allowed: true } : { allowed: false, challenge: CHALLENGE };
    },
  };
}
