/**
 * Request authentication: the one seam.
 *
 * The server asks an `Authenticator` one question per request and acts only on its answer, so a different way of
 * proving who is calling (Google sign-in with OAuth, `src/oauth/`) is a new `Authenticator` handed to `createHandler`,
 * not a rewrite of the request path. What a decision may carry is deliberately small: allowed, or a challenge for the
 * `WWW-Authenticate` header. It names no user and no library, because this server serves one person's key.
 *
 * A way of signing in that is more than a header check also has pages of its own: OAuth is discovery, registration, a
 * consent page and a token endpoint, all of which a caller must reach before it has a credential. `serve` is where an
 * `Authenticator` answers those; the bearer check has none, so with it every path but `/health` still needs the token.
 *
 * The bearer implementation compares in constant time. It follows `tokensMatch` in `apps/mcp/src/principal.ts`:
 * hash both sides to 32 bytes first, so neither the length nor a matching prefix of the real token can be measured,
 * then compare the digests without an early exit. The fold is `crypto.timingSafeEqual` instead of a hand-written loop.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { MAX_TOKEN_LENGTH } from './config';

/** The same constant `config.ts` enforces at start: what it accepts is what this check can compare. */
export { MAX_TOKEN_LENGTH };

export type AuthDecision = { allowed: true } | { allowed: false; challenge: string };

export interface Authenticator {
  authenticate(request: Request): Promise<AuthDecision>;
  /**
   * The routes this way of signing in answers for itself, asked after `Host` and `Origin` pass and before
   * `authenticate`. Return a response for a path it owns and `null` for every other, which then needs a credential as
   * usual. Fail closed: a throw is never read as "not mine".
   */
  serve?(request: Request): Promise<Response | null>;
}

const BEARER = /^Bearer[ \t]+(\S+)[ \t]*$/i;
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
      const usable = presented !== '' && presented.length <= MAX_TOKEN_LENGTH;
      return matched && usable ? { allowed: true } : { allowed: false, challenge: CHALLENGE };
    },
  };
}
