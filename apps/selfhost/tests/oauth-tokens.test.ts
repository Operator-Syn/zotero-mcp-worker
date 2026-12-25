import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { OAUTH_LIMITS, RateLimits } from '../src/oauth/limits';
import { GOOGLE_CLIENT_SECRET, ZOTERO_KEY } from './helpers';
import { CLAUDE_CALLBACK, type Harness, OWNER, pkce, RESOURCE, withHarness } from './helpers/oauth-harness';

/**
 * What the token endpoint hands out and what the MCP door accepts for it. A code is worth one exchange, for the client
 * and the redirect it was issued for, with the verifier that matches its challenge. A token is worth one resource, for
 * an hour, and only while the account it was issued to is still on the allow-list. Nothing that can be spent is kept
 * on disk as it was given out, and nothing here ever holds the Zotero key.
 */

afterEach(() => setSystemTime());

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

/** A code for a new client, redeemed by nobody yet. */
async function issued(h: Harness, register: Record<string, unknown> = {}) {
  const { clientId } = await h.register(register);
  const challenge = pkce();
  const signed = await h.signIn({ clientId, pkce: challenge });
  if (signed.code === null) throw new Error('no code was issued');
  return { clientId, challenge, code: signed.code };
}

const error = (tokens: { body: Record<string, unknown> }) => String(tokens.body.error);

describe('exchanging a code', () => {
  it('gives an access token that opens the door, and a refresh token to renew it', () =>
    withHarness(async (h) => {
      const { clientId, challenge, code } = await issued(h);
      const tokens = await h.exchange(clientId, code, challenge.verifier);
      expect(tokens.status).toBe(200);
      expect(String(tokens.body.token_type)).toMatch(/^bearer$/i);
      expect(Number(tokens.body.expires_in)).toBeGreaterThan(3000);
      expect(Number(tokens.body.expires_in)).toBeLessThanOrEqual(3600);
      expect(tokens.access.length).toBeGreaterThan(40);
      expect(tokens.refresh.length).toBeGreaterThan(40);
      expect(tokens.access).not.toBe(tokens.refresh);
      expect(Object.keys(tokens.body).sort()).not.toContain('id_token');

      const listed = await h.mcp(tokens.access);
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as { result: { tools: unknown[] } };
      expect(body.result.tools.length).toBe(20);
    }));

  it('is not cached, whatever happens', () =>
    withHarness(async (h) => {
      const { clientId, challenge, code } = await issued(h);
      for (const verifier of [challenge.verifier, 'wrong']) {
        const response = await h.form('/oauth/token', {
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          redirect_uri: CLAUDE_CALLBACK,
          code_verifier: verifier,
        });
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      }
    }));

  it('works once: the second try is refused, and takes the first one’s tokens with it', () =>
    withHarness(async (h) => {
      const { clientId, challenge, code } = await issued(h);
      const first = await h.exchange(clientId, code, challenge.verifier);
      expect(first.status).toBe(200);
      expect((await h.mcp(first.access)).status).toBe(200);

      const second = await h.exchange(clientId, code, challenge.verifier);
      expect(second.status).toBe(400);
      expect(error(second)).toBe('invalid_grant');
      // RFC 9700: a code that is used twice has been stolen, so what was issued for it is withdrawn.
      expect((await h.mcp(first.access)).status).toBe(401);
      expect((await h.refresh(clientId, first.refresh)).status).toBe(400);
    }));

  it('works for one of two requests that arrive at the same moment', () =>
    withHarness(async (h) => {
      const { clientId, challenge, code } = await issued(h);
      const both = await Promise.all([
        h.exchange(clientId, code, challenge.verifier),
        h.exchange(clientId, code, challenge.verifier),
      ]);
      expect(both.map((t) => t.status).sort()).toEqual([200, 400]);
    }));

  it('is refused when the verifier is not the one that made the challenge', () =>
    withHarness(async (h) => {
      const { clientId, code } = await issued(h);
      const tokens = await h.exchange(clientId, code, pkce().verifier);
      expect(tokens.status).toBe(400);
      expect(error(tokens)).toBe('invalid_grant');
      expect(tokens.access).toBe('');
    }));

  it.each([
    ['no verifier', { code_verifier: undefined }],
    ['an empty verifier', { code_verifier: '' }],
    ['the challenge sent as the verifier', { code_verifier: 'CHALLENGE' }],
  ])('is refused with %s', (_name, extra) =>
    withHarness(async (h) => {
      const { clientId, challenge, code } = await issued(h);
      const fields = {
        ...extra,
        code_verifier: extra.code_verifier === 'CHALLENGE' ? challenge.challenge : extra.code_verifier,
      };
      const tokens = await h.exchange(clientId, code, challenge.verifier, fields);
      expect(tokens.status).toBe(400);
      expect(error(tokens)).toMatch(/^invalid_(grant|request)$/);
      expect(tokens.access).toBe('');
    }),
  );

  it('is refused for another client, even one that is just as public', () =>
    withHarness(async (h) => {
      const { code, challenge } = await issued(h);
      const other = await h.register();
      const tokens = await h.exchange(other.clientId, code, challenge.verifier);
      expect(tokens.status).toBe(400);
      expect(tokens.access).toBe('');
    }));

  it.each([
    ['another redirect address', { redirect_uri: 'https://evil.example/cb' }],
    ['a redirect address with a path added', { redirect_uri: `${CLAUDE_CALLBACK}/x` }],
  ])('is refused with %s', (_name, extra) =>
    withHarness(async (h) => {
      const { clientId, challenge, code } = await issued(h);
      const tokens = await h.exchange(clientId, code, challenge.verifier, extra);
      expect(tokens.status).toBe(400);
      expect(tokens.access).toBe('');
    }),
  );

  it.each([
    ['another server', 'https://evil.example/mcp'],
    ['this server with a path added', `${RESOURCE}/extra`],
    ['this server, without the path', 'https://mcp.example.com'],
  ])('is refused when the token is asked for %s', (_name, resource) =>
    withHarness(async (h) => {
      const { clientId, challenge, code } = await issued(h);
      const tokens = await h.exchange(clientId, code, challenge.verifier, { resource });
      expect(tokens.status).toBe(400);
      expect(error(tokens)).toBe('invalid_target');
      expect(tokens.access).toBe('');
    }),
  );

  it.each([
    ['nothing', ''],
    ['a made-up code', 'a:b:c'],
    ['a code with the wrong shape', 'not-a-code'],
    ['a code with a long tail', `a:b:${'c'.repeat(3000)}`],
  ])('is refused for %s', (_name, code) =>
    withHarness(async (h) => {
      const { clientId, challenge } = await issued(h);
      const tokens = await h.exchange(clientId, code, challenge.verifier);
      expect(tokens.status).toBe(400);
      expect(tokens.access).toBe('');
    }),
  );

  it('is refused when the code has waited too long', () =>
    withHarness(async (h) => {
      const { clientId, challenge, code } = await issued(h);
      setSystemTime(new Date(Date.now() + 11 * 60 * 1000));
      const tokens = await h.exchange(clientId, code, challenge.verifier);
      expect(tokens.status).toBe(400);
      expect(error(tokens)).toBe('invalid_grant');
    }));

  it.each([
    ['client credentials', 'client_credentials'],
    ['a password', 'password'],
    ['token exchange', 'urn:ietf:params:oauth:grant-type:token-exchange'],
    ['a JWT assertion', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
    ['nothing', ''],
    ['something made up', 'anything'],
  ])('is not a way to get a token: %s', (_name, grantType) =>
    withHarness(async (h) => {
      const { clientId } = await h.register();
      const response = await h.form('/oauth/token', { grant_type: grantType, client_id: clientId, resource: RESOURCE });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toMatch(
        /^(unsupported_grant_type|invalid_request)$/,
      );
    }),
  );

  it('needs the secret of a client that has one, and gives it nothing if it is wrong', () =>
    withHarness(async (h) => {
      const registered = await h.register({ token_endpoint_auth_method: 'client_secret_post' });
      const challenge = pkce();
      const signed = await h.signIn({ clientId: registered.clientId, pkce: challenge });
      const code = signed.code ?? '';
      const wrong = await h.exchange(registered.clientId, code, challenge.verifier, { client_secret: 'wrong' });
      expect(wrong.status).toBe(401);
      expect(error(wrong)).toBe('invalid_client');
      const none = await h.exchange(registered.clientId, code, challenge.verifier);
      expect(none.status).toBe(401);
      const right = await h.exchange(registered.clientId, code, challenge.verifier, {
        client_secret: String(registered.body.client_secret),
      });
      expect(right.status).toBe(200);
    }));
});

describe('what the endpoint will read', () => {
  it('takes a form and nothing else', () =>
    withHarness(async (h) => {
      const { clientId, challenge, code } = await issued(h);
      const asJson = await h.send('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          code_verifier: challenge.verifier,
        }),
      });
      expect(asJson.status).toBe(400);
      expect((await h.exchange(clientId, code, challenge.verifier)).status).toBe(200);
    }));

  it('takes POST and nothing else', () =>
    withHarness(async (h) => {
      for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
        expect((await h.send('/oauth/token', { method })).status).toBe(405);
      }
    }));

  it('refuses a parameter given twice, which is how a check is made to look at the wrong one', () =>
    withHarness(async (h) => {
      const { clientId, challenge, code } = await issued(h);
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: CLAUDE_CALLBACK,
        code_verifier: challenge.verifier,
      });
      body.append('code_verifier', 'wrong');
      const response = await h.send('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://mcp.example.com' },
        body: body.toString(),
      });
      expect(response.status).toBe(400);
    }));

  it('reads at most sixteen kilobytes', () =>
    withHarness(async (h) => {
      const response = await h.form('/oauth/token', { grant_type: 'refresh_token', padding: 'x'.repeat(40_000) });
      expect(response.status).toBe(413);
    }));

  it('answers a flood with a wait, not with work', () => {
    let clock = 5_000_000;
    return withHarness(
      async (h) => {
        const { clientId } = await h.register();
        let refused: Response | null = null;
        for (let i = 0; i < OAUTH_LIMITS.token.capacity + 5 && refused === null; i += 1) {
          const response = await h.form('/oauth/token', {
            grant_type: 'refresh_token',
            refresh_token: 'a:b:c',
            client_id: clientId,
          });
          if (response.status === 429) refused = response;
        }
        if (refused === null) throw new Error('the token endpoint never answered 429');
        expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
        expect(((await refused.json()) as { error: string }).error).toBe('temporarily_unavailable');
        clock += 2000;
        const later = await h.form('/oauth/token', {
          grant_type: 'refresh_token',
          refresh_token: 'a:b:c',
          client_id: clientId,
        });
        expect(later.status).not.toBe(429);
      },
      { rates: new RateLimits(OAUTH_LIMITS, () => clock) },
    );
  });
});

describe('refreshing', () => {
  it('gives a new access token and a new refresh token', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      const renewed = await h.refresh(clientId, tokens.refresh);
      expect(renewed.status).toBe(200);
      expect(renewed.access).not.toBe(tokens.access);
      expect(renewed.refresh).not.toBe(tokens.refresh);
      expect((await h.mcp(renewed.access)).status).toBe(200);
    }));

  it('stops working with the old refresh token once a newer one has been used', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      const second = await h.refresh(clientId, tokens.refresh);
      expect(second.status).toBe(200);
      const third = await h.refresh(clientId, second.refresh);
      expect(third.status).toBe(200);
      const stale = await h.refresh(clientId, tokens.refresh);
      expect(stale.status).toBe(400);
      expect(error(stale)).toBe('invalid_grant');
    }));

  it('keeps the previous refresh token working as retry grace, and re-arms it on every replay', () =>
    withHarness(async (h) => {
      // Rotation is not an enforced revocation property: the library keeps the immediately-previous refresh token
      // alive so a lost response can be retried, and a replay of it re-arms that grace.
      const { clientId, tokens } = await h.connect();
      const b = await h.refresh(clientId, tokens.refresh);
      expect(b.status).toBe(200);
      const c = await h.refresh(clientId, tokens.refresh);
      expect(c.status).toBe(200);
      expect(c.refresh).not.toBe(b.refresh);
      // B is now the previous-of-previous, so it is refused.
      const refusedB = await h.refresh(clientId, b.refresh);
      expect(refusedB.status).toBe(400);
      expect(error(refusedB)).toBe('invalid_grant');
      // A is still the previous token of the live one and can be replayed again, as many times as the caller likes.
      expect((await h.refresh(clientId, tokens.refresh)).status).toBe(200);
    }));

  it('is refused for a different client than the one the token was given to', () =>
    withHarness(async (h) => {
      const { tokens } = await h.connect();
      const other = await h.register();
      const refused = await h.refresh(other.clientId, tokens.refresh);
      expect(refused.status).toBe(400);
      expect(refused.access).toBe('');
    }));

  it('is refused for an access token, a made-up token and no token', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      for (const token of [tokens.access, 'a:b:c', '', 'x'.repeat(5000)]) {
        const refused = await h.refresh(clientId, token);
        expect(refused.status).toBe(400);
        expect(refused.access).toBe('');
      }
    }));

  it('can be asked for the resource again, and only for this one', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      const wrong = await h.refresh(clientId, tokens.refresh, { resource: 'https://evil.example/mcp' });
      expect(wrong.status).toBe(400);
      expect(error(wrong)).toBe('invalid_target');
      expect((await h.refresh(clientId, tokens.refresh, { resource: undefined })).status).toBe(200);
    }));

  it('can be revoked, after which the refresh token is dead', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      const revoked = await h.form('/oauth/token', {
        token: tokens.refresh,
        token_type_hint: 'refresh_token',
        client_id: clientId,
      });
      expect(revoked.status).toBe(200);
      const refused = await h.refresh(clientId, tokens.refresh);
      expect(refused.status).toBe(400);
    }));

  it('cannot be revoked by someone who is not the client', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      const other = await h.register();
      await h.form('/oauth/token', {
        token: tokens.refresh,
        token_type_hint: 'refresh_token',
        client_id: other.clientId,
      });
      expect((await h.refresh(clientId, tokens.refresh)).status).toBe(200);
    }));
});

describe('how long things last', () => {
  it('an access token stops at an hour, and a refresh brings it back', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      setSystemTime(new Date(Date.now() + HOUR - 60_000));
      expect((await h.mcp(tokens.access)).status).toBe(200);
      setSystemTime(new Date(Date.now() + 2 * 60_000));
      const expired = await h.mcp(tokens.access);
      expect(expired.status).toBe(401);
      expect(expired.headers.get('www-authenticate')).toContain('resource_metadata=');
      const renewed = await h.refresh(clientId, tokens.refresh);
      expect(renewed.status).toBe(200);
      expect((await h.mcp(renewed.access)).status).toBe(200);
    }));

  it('a sign-in lasts thirty days however often it is refreshed, and then the person signs in again', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      let current = tokens;
      for (let week = 0; week < 5; week += 1) {
        setSystemTime(new Date(Date.now() + 5 * DAY));
        current = await h.refresh(clientId, current.refresh);
        expect(current.status).toBe(200);
      }
      setSystemTime(new Date(Date.now() + 6 * DAY));
      const late = await h.refresh(clientId, current.refresh);
      expect(late.status).toBe(400);
      expect(error(late)).toBe('invalid_grant');
      expect((await h.mcp(current.access)).status).toBe(401);
    }));
});

describe('the door', () => {
  it('refuses what is not an access token for this server, and says so the same way each time', () =>
    withHarness(async (h) => {
      const { tokens } = await h.connect();
      const [user = '', grant = '', secret = ''] = tokens.access.split(':');
      const bad = [
        '',
        'nope',
        `${user}:${grant}`,
        `${user}:${grant}:${secret}:extra`,
        `${user}:${grant}:${secret.slice(0, -1)}`,
        `${user}:${grant}:${secret}x`,
        `${user}:${grant}:${secret.toUpperCase()}`,
        `x:${grant}:${secret}`,
        `${user}:x:${secret}`,
        tokens.refresh,
        'a'.repeat(4097),
        `${tokens.access} ${tokens.access}`,
      ];
      const bodies = new Set<string>();
      const challenges = new Set<string>();
      for (const token of bad) {
        const response = await h.send('/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        expect(response.status).toBe(401);
        bodies.add(await response.text());
        challenges.add(response.headers.get('www-authenticate') ?? '');
      }
      // One body for all of them. The challenge is the library's: it adds `error="invalid_token"` (RFC 6750) when a
      // well-formed credential was refused, and leaves it off when there was nothing it could read as one.
      expect([...bodies]).toEqual(['{"error":"Unauthorized"}']);
      for (const challenge of challenges) {
        expect([
          `Bearer realm="OAuth", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"`,
          `Bearer realm="OAuth", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", error="invalid_token"`,
        ]).toContain(challenge);
      }
      expect((await h.mcp(tokens.access)).status).toBe(200);
    }));

  it('takes the word Bearer however it is capitalised, and nothing else', () =>
    withHarness(async (h) => {
      const { tokens } = await h.connect();
      const call = (authorization: string) =>
        h.send('/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
      expect((await call(`bearer ${tokens.access}`)).status).toBe(200);
      expect((await call(`BEARER ${tokens.access}`)).status).toBe(200);
      expect((await call(`Token ${tokens.access}`)).status).toBe(401);
      expect((await call(`Basic ${tokens.access}`)).status).toBe(401);
      expect((await call(tokens.access)).status).toBe(401);
    }));

  it('refuses a token that was made for another server, though it is genuine and unexpired', () =>
    withHarness(async (h) => {
      const { tokens } = await h.connect();
      // The same storage, another public name: a token's audience is the server it was issued for.
      const other = await h.restart({ PUBLIC_BASE_URL: 'https://other.example' });
      const refused = await other.mcp(tokens.access);
      expect(refused.status).toBe(401);
      expect(refused.headers.get('www-authenticate')).toContain(
        'https://other.example/.well-known/oauth-protected-resource/mcp',
      );
      expect((await h.mcp(tokens.access)).status).toBe(200);
    }));

  it('refuses a token once its account has been taken off the allow-list, and a refresh too', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      const changed = await h.restart({ OAUTH_ALLOWED_EMAILS: 'someone.else@example.com' });
      expect((await changed.mcp(tokens.access)).status).toBe(401);
      const refresh = await changed.refresh(clientId, tokens.refresh);
      expect(refresh.status).toBe(400);
      expect(error(refresh)).toBe('invalid_grant');
      expect(refresh.access).toBe('');
    }));

  it('keeps working across a restart, because what it knows is on disk', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      const again = await h.restart();
      expect((await again.mcp(tokens.access)).status).toBe(200);
      expect((await again.refresh(clientId, tokens.refresh)).status).toBe(200);
    }));
});

describe('what is kept', () => {
  async function everythingStored(h: Harness): Promise<string> {
    const listed = await h.oauthStore.list({ limit: 1000 });
    const values = await Promise.all(
      listed.keys.map(async (key) => `${key.name}\n${await h.oauthStore.get(key.name)}`),
    );
    return values.join('\n');
  }

  it('is not a token anyone could spend, and has no Zotero key and no Google secret in it', () =>
    withHarness(async (h) => {
      const { tokens, pkce: challenge } = await h.connect();
      const stored = await everythingStored(h);
      expect(stored.length).toBeGreaterThan(0);
      for (const secret of [
        tokens.access.split(':')[2] ?? 'x',
        tokens.refresh.split(':')[2] ?? 'x',
        tokens.access,
        tokens.refresh,
        challenge.verifier,
        ZOTERO_KEY,
        GOOGLE_CLIENT_SECRET,
      ]) {
        expect(stored).not.toContain(secret);
      }
      expect(stored).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}/);
    }));

  it('is not in the log either, from the first request to the last', () =>
    withHarness(async (h) => {
      const { clientId, tokens } = await h.connect();
      await h.refresh(clientId, tokens.refresh);
      await h.refresh(clientId, 'a:b:c');
      await h.exchange(clientId, 'a:b:c', 'v');
      await h.mcp('nope');
      const log = h.logs.join('\n');
      for (const secret of [tokens.access, tokens.refresh, GOOGLE_CLIENT_SECRET, ZOTERO_KEY, OWNER.sub, OWNER.email]) {
        expect(log).not.toContain(secret);
      }
    }));
});
