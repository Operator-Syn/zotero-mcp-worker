import { env, SELF } from 'cloudflare:test';
import { MAILJET_SEND_URL } from '@zmcp/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import migration0001 from '../../../packages/core/migrations/0001_tenants.sql?raw';
import migration0004 from '../../../packages/core/migrations/0004_accounts.sql?raw';
import migration0007 from '../../../packages/core/migrations/0007_audit_events.sql?raw';
import migration0008 from '../../../packages/core/migrations/0008_donations.sql?raw';
import migration0009 from '../../../packages/core/migrations/0009_connect_sessions.sql?raw';
import migration0012 from '../../../packages/core/migrations/0012_audit_credential_rotated.sql?raw';
import migration0017 from '../../../packages/core/migrations/0017_audit_suspension.sql?raw';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import migration0028 from '../../../packages/core/migrations/0028_account_deletion.sql?raw';
import { encodeBase64url } from '../src/base64url';
import AuthWorker from '../src/index';
import { MCP_RESOURCE } from '../src/resource';

/**
 * Hardening proofs for issues #375 and #390: anonymous sign-in state creation and dynamic client
 * registration are rate limited and size capped, and account deletion state is authoritative over
 * any grant or token an in-flight exchange or refresh could write back.
 */

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const REDIRECT_URI = 'https://client.example/cb';
// RFC 7636 appendix B: the verifier whose S256 challenge is CHALLENGE.
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

const db = env.DB;
const worker = new AuthWorker({} as ExecutionContext, env as unknown as Env);

const keyPair = (await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
)) as CryptoKeyPair;
const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
const signingJwk = { ...publicJwk, kid: 'test-key' };

const MAILJET_SUCCESS =
  '{"Messages":[{"Status":"success","To":[{"Email":"reader@example.com","MessageID":1,"MessageUUID":"u"}]}]}';

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function resetSchema(): Promise<void> {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS email_log'),
    db.prepare('DROP TABLE IF EXISTS connect_sessions'),
    db.prepare('DROP TABLE IF EXISTS connect_states'),
    db.prepare('DROP TABLE IF EXISTS audit_events'),
    db.prepare('DROP TABLE IF EXISTS donation_events'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  await db.batch(statements(migration0001).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0004).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0007).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0008).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0012).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0017).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0009).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0021).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0028).map((statement) => db.prepare(statement)));
}

async function googleIdToken(nonce: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64url(
    new TextEncoder().encode(JSON.stringify({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })),
  );
  const claims = encodeBase64url(
    new TextEncoder().encode(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: CLIENT_ID,
        sub: 'hardening-subject',
        email: 'reader@example.com',
        email_verified: true,
        iat: now,
        exp: now + 3600,
        nonce,
      }),
    ),
  );
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    keyPair.privateKey,
    new TextEncoder().encode(`${header}.${claims}`),
  );
  return `${header}.${claims}.${encodeBase64url(new Uint8Array(signature))}`;
}

async function stubGoogle(nonce: string): Promise<void> {
  const idToken = await googleIdToken(nonce);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (request: RequestInfo | URL) => {
      const url = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url;
      if (url === MAILJET_SEND_URL) return new Response(MAILJET_SUCCESS);
      if (url === 'https://oauth2.googleapis.com/token') {
        return Response.json({
          access_token: 'test-access',
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: idToken,
        });
      }
      if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [signingJwk] });
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

function registrationBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    redirect_uris: [REDIRECT_URI],
    client_name: 'Hardening client',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...overrides,
  };
}

function register(clientIp?: string, overrides: Record<string, unknown> = {}): Promise<Response> {
  return SELF.fetch('https://auth.syn-forge.com/oauth/register', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(clientIp === undefined ? {} : { 'cf-connecting-ip': clientIp }),
    },
    body: JSON.stringify(registrationBody(overrides)),
  });
}

async function registeredClient(clientIp?: string): Promise<string> {
  const response = await register(clientIp);
  expect(response.status).toBe(201);
  const body = (await response.json()) as { client_id?: unknown };
  expect(typeof body.client_id).toBe('string');
  return body.client_id as string;
}

function authorizeUrl(clientId: string): string {
  return `https://auth.syn-forge.com/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: 'zotero.read zotero.write offline_access',
    state: 'client-state',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
  }).toString()}`;
}

interface GrantMaterial {
  accountId: number;
  clientId: string;
  code: string;
  redirect: URL;
}

/** Run the whole authorization flow and return what the client is handed after consent (an unused code). */
async function authorizeToCode(clientIp?: string): Promise<GrantMaterial> {
  const clientId = await registeredClient(clientIp);
  const authorize = await SELF.fetch(authorizeUrl(clientId), { redirect: 'manual' });
  expect(authorize.status).toBe(302);
  const google = new URL(authorize.headers.get('location') ?? '');
  const nonce = google.searchParams.get('nonce') ?? '';
  const state = google.searchParams.get('state') ?? '';
  expect(nonce).toBeTruthy();
  expect(state).toBeTruthy();

  await stubGoogle(nonce);
  const callback = await SELF.fetch(
    `https://auth.syn-forge.com/auth/google/callback?${new URLSearchParams({ code: 'test-code', state }).toString()}`,
  );
  expect(callback.status).toBe(200);
  const pending = /name="pending" value="([^"]+)"/.exec(await callback.text())?.[1] ?? '';
  expect(pending).not.toBe('');

  const consent = await SELF.fetch('https://auth.syn-forge.com/authorize/consent', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pending, decision: 'approve' }).toString(),
  });
  expect(consent.status).toBe(302);
  const redirect = new URL(consent.headers.get('location') ?? '');
  const code = redirect.searchParams.get('code') ?? '';
  expect(code).toBeTruthy();

  const account = await db.prepare('SELECT id FROM accounts ORDER BY id DESC LIMIT 1').first<{ id: number }>();
  expect(account).not.toBeNull();
  return { accountId: account?.id as number, clientId, code, redirect };
}

function tokenRequest(fields: Record<string, string>): Promise<Response> {
  return SELF.fetch('https://auth.syn-forge.com/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

function exchangeCode(material: GrantMaterial): Promise<Response> {
  return tokenRequest({
    grant_type: 'authorization_code',
    code: material.code,
    redirect_uri: REDIRECT_URI,
    client_id: material.clientId,
    code_verifier: VERIFIER,
  });
}

async function grantKeys(): Promise<string[]> {
  const listed = await env.OAUTH_KV.list({ prefix: 'grant:' });
  return listed.keys.map((key) => key.name);
}

async function markPending(accountId: number): Promise<void> {
  const now = Date.now();
  await db
    .prepare('UPDATE accounts SET deletion_requested_at = ?, deletion_scheduled_for = ? WHERE id = ?')
    .bind(now, now + 7 * 24 * 60 * 60 * 1000, accountId)
    .run();
}

describe('authorization server hardening', () => {
  beforeEach(async () => {
    for (const { name } of (await env.OAUTH_KV.list()).keys) await env.OAUTH_KV.delete(name);
    await resetSchema();
    vi.unstubAllGlobals();
  });

  it('refuses oversized client metadata and stores no client record', async () => {
    const oversizedName = await register(undefined, { client_name: 'A'.repeat(300) });
    expect(oversizedName.status).toBe(400);
    expect(await oversizedName.text()).toMatch(/client_name/i);
    await expect(env.OAUTH_KV.list({ prefix: 'client:' })).resolves.toMatchObject({ keys: [] });

    // Under the raw body cap, but the serialized metadata is far over the record cap.
    const oversizedMetadata = await register(undefined, { software_statement: 'B'.repeat(5000) });
    expect(oversizedMetadata.status).toBe(400);
    await expect(env.OAUTH_KV.list({ prefix: 'client:' })).resolves.toMatchObject({ keys: [] });

    // A compliant registration is still accepted.
    await expect(registeredClient()).resolves.toBeTypeOf('string');
  });

  it('refuses a huge registration body before the provider parses it', async () => {
    const response = await SELF.fetch('https://auth.syn-forge.com/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(registrationBody({ client_name: 'A'.repeat(200_000) })),
    });
    expect(response.status).toBe(413);
    await expect(env.OAUTH_KV.list({ prefix: 'client:' })).resolves.toMatchObject({ keys: [] });
  });

  it('rate limits anonymous /connect/signin and writes no state past the cap (issue #375)', async () => {
    const ip = '198.51.100.24';
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 61; attempt++) {
      const response = await SELF.fetch('https://auth.syn-forge.com/connect/signin', {
        redirect: 'manual',
        headers: { 'cf-connecting-ip': ip },
      });
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 60).every((status) => status === 302)).toBe(true);
    expect(statuses[60]).toBe(429);
    const states = await env.OAUTH_KV.list({ prefix: 'connect_state:' });
    expect(states.keys.length).toBeLessThanOrEqual(60);
  });

  it('rate limits dynamic client registration and stores no client past the cap (issue #375)', async () => {
    const ip = '198.51.100.25';
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 61; attempt++) {
      statuses.push((await register(ip)).status);
    }
    expect(statuses.slice(0, 60).every((status) => status === 201)).toBe(true);
    expect(statuses[60]).toBe(429);
    const clients = await env.OAUTH_KV.list({ prefix: 'client:' });
    expect(clients.keys.length).toBeLessThanOrEqual(60);
  });

  it('refuses a refresh token once the account is scheduled for deletion, and revokes the grant (issue #390)', async () => {
    const material = await authorizeToCode();
    const exchanged = await exchangeCode(material);
    expect(exchanged.status).toBe(200);
    const tokens = (await exchanged.json()) as { access_token: string; refresh_token: string };
    expect(tokens.refresh_token).toBeTypeOf('string');
    await expect(grantKeys()).resolves.toHaveLength(1);

    // A control: while the account is healthy, the token validates.
    const healthy = await worker.validateToken(MCP_RESOURCE, tokens.access_token);
    expect(healthy).not.toBeNull();
    expect(healthy?.props.accountId).toBe(material.accountId);

    await markPending(material.accountId);

    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: material.clientId,
    });
    expect(refreshed.status).toBe(400);
    expect(await refreshed.json()).toMatchObject({ error: 'invalid_grant' });
    await expect(grantKeys()).resolves.toHaveLength(0);
  });

  it('refuses an authorization-code exchange once the account is scheduled for deletion (issue #390)', async () => {
    const material = await authorizeToCode();
    await expect(grantKeys()).resolves.toHaveLength(1);

    await markPending(material.accountId);

    const exchanged = await exchangeCode(material);
    expect(exchanged.status).toBe(400);
    expect(await exchanged.json()).toMatchObject({ error: 'invalid_grant' });
    await expect(grantKeys()).resolves.toHaveLength(0);
  });

  it('validateToken refuses a live token for a pending or purged account (issue #390)', async () => {
    const material = await authorizeToCode();
    const exchanged = await exchangeCode(material);
    expect(exchanged.status).toBe(200);
    const tokens = (await exchanged.json()) as { access_token: string };

    await expect(worker.validateToken(MCP_RESOURCE, tokens.access_token)).resolves.not.toBeNull();

    await markPending(material.accountId);
    await expect(worker.validateToken(MCP_RESOURCE, tokens.access_token)).resolves.toBeNull();

    // Cancelling the deletion makes the account valid again.
    await db
      .prepare('UPDATE accounts SET deletion_requested_at = NULL, deletion_scheduled_for = NULL WHERE id = ?')
      .bind(material.accountId)
      .run();
    await expect(worker.validateToken(MCP_RESOURCE, tokens.access_token)).resolves.not.toBeNull();

    // A purged account (row gone) is refused without any other state.
    await db.prepare('DELETE FROM accounts WHERE id = ?').bind(material.accountId).run();
    await expect(worker.validateToken(MCP_RESOURCE, tokens.access_token)).resolves.toBeNull();
  });

  it('revokes again when deletion starts while a refresh is in flight (issue #390)', async () => {
    const material = await authorizeToCode();
    const exchanged = await exchangeCode(material);
    expect(exchanged.status).toBe(200);
    const first = (await exchanged.json()) as { refresh_token: string };

    // The control: a healthy account refreshes normally.
    const healthy = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: material.clientId,
    });
    expect(healthy.status).toBe(200);
    const rotated = (await healthy.json()) as { refresh_token: string };

    // In the race the issue describes, deletion starts after the exchange callback checked the account
    // and before the provider finished writing the grant back. The first deletion-state read answers
    // healthy (as it would have for the callback) and every later one answers pending.
    let checks = 0;
    const racingDb = new Proxy(db, {
      get(target, property) {
        if (property !== 'prepare') {
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (query: string) => {
          if (!query.includes('SELECT deletion_requested_at FROM accounts')) return target.prepare(query);
          return {
            bind: () => ({
              first: async () => {
                checks += 1;
                return checks === 1 ? { deletion_requested_at: null } : { deletion_requested_at: Date.now() };
              },
            }),
          };
        };
      },
    }) as unknown as D1Database;
    const racingWorker = new AuthWorker({} as ExecutionContext, { ...env, DB: racingDb } as unknown as Env);

    const refreshed = await racingWorker.fetch(
      new Request('https://auth.syn-forge.com/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: rotated.refresh_token,
          client_id: material.clientId,
        }).toString(),
      }),
    );
    expect(checks).toBe(2);
    expect(refreshed.status).toBe(400);
    expect(await refreshed.json()).toMatchObject({ error: 'invalid_grant' });
    await expect(grantKeys()).resolves.toHaveLength(0);
  });

  const refreshWith = (material: GrantMaterial, refreshToken: string): Promise<Response> =>
    tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: material.clientId });

  it('treats reuse of a rotated refresh token as grant compromise (issue #388)', async () => {
    const material = await authorizeToCode();
    const exchanged = await exchangeCode(material);
    expect(exchanged.status).toBe(200);
    const a = (await exchanged.json()) as { refresh_token: string };

    const rotated = await refreshWith(material, a.refresh_token);
    expect(rotated.status).toBe(200);
    const b = (await rotated.json()) as { access_token: string; refresh_token: string };
    await expect(worker.validateToken(MCP_RESOURCE, b.access_token)).resolves.not.toBeNull();

    // The old token is no longer valid, and presenting it kills the whole grant.
    const reused = await refreshWith(material, a.refresh_token);
    expect(reused.status).toBe(400);
    expect(await reused.json()).toMatchObject({ error: 'invalid_grant' });
    await expect(grantKeys()).resolves.toHaveLength(0);

    // The legitimate holder of the newest token is signed out too.
    const newest = await refreshWith(material, b.refresh_token);
    expect(newest.status).toBe(400);
    expect(await newest.json()).toMatchObject({ error: 'invalid_grant' });
    await expect(worker.validateToken(MCP_RESOURCE, b.access_token)).resolves.toBeNull();
  });

  it('refuses a stale token down the rotation chain, and revokes on replay of the previous one (issue #388)', async () => {
    const material = await authorizeToCode();
    const exchanged = await exchangeCode(material);
    const a = (await exchanged.json()) as { refresh_token: string };

    const toB = await refreshWith(material, a.refresh_token);
    expect(toB.status).toBe(200);
    const b = (await toB.json()) as { refresh_token: string };
    const toC = await refreshWith(material, b.refresh_token);
    expect(toC.status).toBe(200);
    const c = (await toC.json()) as { access_token: string; refresh_token: string };

    // A is two rotations old: the provider remembers only the previous token, so A is simply invalid.
    const stale = await refreshWith(material, a.refresh_token);
    expect(stale.status).toBe(400);
    expect(await stale.json()).toMatchObject({ error: 'invalid_grant' });

    // B is the previous token: replaying it is reuse and kills the grant, newest token included.
    const replayed = await refreshWith(material, b.refresh_token);
    expect(replayed.status).toBe(400);
    expect(await replayed.json()).toMatchObject({ error: 'invalid_grant' });
    await expect(grantKeys()).resolves.toHaveLength(0);

    expect((await refreshWith(material, c.refresh_token)).status).toBe(400);
    await expect(worker.validateToken(MCP_RESOURCE, c.access_token)).resolves.toBeNull();
  });

  it('refuses a two-rotations-old refresh token as a plain mismatch and leaves the grant alive (issue #388)', async () => {
    const material = await authorizeToCode();
    const exchanged = await exchangeCode(material);
    const a = (await exchanged.json()) as { refresh_token: string };
    const b = (await (await refreshWith(material, a.refresh_token)).json()) as { refresh_token: string };
    const c = (await (await refreshWith(material, b.refresh_token)).json()) as { refresh_token: string };

    // A is two rotations old: the provider remembers only the previous token, so this is a plain mismatch,
    // not reuse, and nothing is revoked.
    const stale = await refreshWith(material, a.refresh_token);
    expect(stale.status).toBe(400);
    expect(await stale.json()).toMatchObject({ error: 'invalid_grant', error_description: 'Invalid refresh token' });
    await expect(grantKeys()).resolves.toHaveLength(1);
    expect((await refreshWith(material, c.refresh_token)).status).toBe(200);
  });

  it('answers a previous-token replay from another client with client_mismatch and revokes nothing (issue #388)', async () => {
    const material = await authorizeToCode();
    const exchanged = await exchangeCode(material);
    const a = (await exchanged.json()) as { refresh_token: string };
    const b = (await (await refreshWith(material, a.refresh_token)).json()) as { refresh_token: string };
    const otherClient = await registeredClient();

    const wrongClient = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: a.refresh_token,
      client_id: otherClient,
    });
    expect(wrongClient.status).toBe(400);
    expect(await wrongClient.json()).toMatchObject({ error: 'invalid_grant', error_description: 'Client ID mismatch' });
    await expect(grantKeys()).resolves.toHaveLength(1);
    expect((await refreshWith(material, b.refresh_token)).status).toBe(200);
  });

  it('revokes only the expired grant when a previous token is presented after expiry (issue #388)', async () => {
    const doomed = await authorizeToCode();
    const other = await authorizeToCode();
    const a = (await (await exchangeCode(doomed)).json()) as { refresh_token: string };
    const b = (await (await refreshWith(doomed, a.refresh_token)).json()) as { refresh_token: string };
    const otherA = (await (await exchangeCode(other)).json()) as { refresh_token: string };

    // Expire the rotated grant in KV: the reuse branch runs before the expiry check, so the previous token
    // still trips revocation.
    const keys = await grantKeys();
    expect(keys).toHaveLength(2);
    let doomedKey: string | null = null;
    for (const key of keys) {
      const data = (await env.OAUTH_KV.get(key, { type: 'json' })) as Record<string, unknown> | null;
      if (data?.previousRefreshTokenId !== undefined) {
        doomedKey = key;
        await env.OAUTH_KV.put(key, JSON.stringify({ ...data, expiresAt: Math.floor(Date.now() / 1000) - 10 }));
      }
    }
    expect(doomedKey).not.toBeNull();

    const reused = await refreshWith(doomed, a.refresh_token);
    expect(reused.status).toBe(400);
    expect(await reused.json()).toMatchObject({ error: 'invalid_grant' });
    const remaining = await grantKeys();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).not.toBe(doomedKey);
    expect((await refreshWith(doomed, b.refresh_token)).status).toBe(400);
    expect((await refreshWith(other, otherA.refresh_token)).status).toBe(200);
  });

  it('documents the residual race: two concurrent refreshes with the same current token both succeed (issue #388)', async () => {
    const material = await authorizeToCode();
    const exchanged = await exchangeCode(material);
    const a = (await exchanged.json()) as { refresh_token: string };

    // Workers KV has no compare-and-set, so the provider's read-modify-write of the grant cannot be made
    // atomic here. Hold the first grant write until both requests have read the grant, which forces the
    // interleaving rather than hoping for it. This pins current behaviour; a fix would flip these asserts.
    let grantReads = 0;
    let release: () => void = () => {};
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const racingKv = new Proxy(env.OAUTH_KV, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== 'function') return value;
        if (property === 'get') {
          return async (key: string, ...rest: unknown[]) => {
            const result = await (value as (...args: unknown[]) => Promise<unknown>).call(target, key, ...rest);
            if (key.startsWith('grant:') && ++grantReads >= 2) release();
            return result;
          };
        }
        if (property === 'put') {
          return async (key: string, ...rest: unknown[]) => {
            if (key.startsWith('grant:')) await bothRead;
            return (value as (...args: unknown[]) => Promise<unknown>).call(target, key, ...rest);
          };
        }
        return value.bind(target);
      },
    }) as unknown as KVNamespace;
    const racingWorker = new AuthWorker({} as ExecutionContext, { ...env, OAUTH_KV: racingKv } as unknown as Env);
    const refresh = () =>
      racingWorker.fetch(
        new Request('https://auth.syn-forge.com/oauth/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: a.refresh_token,
            client_id: material.clientId,
          }).toString(),
        }),
      );

    const [first, second] = await Promise.all([refresh(), refresh()]);
    expect(grantReads).toBeGreaterThanOrEqual(2);
    expect([first.status, second.status]).toEqual([200, 200]);
  });
});
