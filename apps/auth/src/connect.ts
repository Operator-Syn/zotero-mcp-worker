/**
 * The Connect surface: a person signs in with Google, attaches their own
 * Zotero Web API key, and sees or removes that connection.
 *
 * The key is the highest-value secret in the product. It is sent to Zotero in
 * an `Authorization` header only, is never put in a URL, is never logged, and
 * leaves this module only as AES-GCM ciphertext. Responses carry the
 * permissions and library names Zotero reports, never the key.
 *
 * The browser session is `./session.ts`, not the OAuth grant: a grant
 * authenticates a client, and this cookie authenticates one account.
 */

import {
  AccountsRepository,
  decryptKey,
  encryptKey,
  type MasterKeyring,
  SQL,
  type Tenant,
  TenantsRepository,
} from '@zmcp/core';
import { exchangeGoogleCode, GOOGLE_ISSUER, GoogleAuthError, googleAuthorizeUrl, verifyGoogleIdToken } from './google';
import {
  clearedSessionCookie,
  createSessionValue,
  sessionAccountId,
  sessionCookie,
  signConnectState,
  verifyConnectState,
} from './session';

const ZOTERO_API = 'https://api.zotero.org';
const ZOTERO_API_VERSION = '3';
/** Zotero keys are short alphanumeric strings; anything else is not submitted. */
const KEY_SHAPE = /^[A-Za-z0-9]{1,128}$/;

/**
 * The account's tenants are owned by the MCP Worker, but this Worker must find
 * the one it attaches a key to. `@zmcp/core` has no by-account accessor and this
 * slice may not add one, so the lookup lives here, as it does in the tenant gate.
 * One account owns one tenant today; the order is deterministic rather than
 * guessing.
 */
const TENANT_ID_BY_ACCOUNT = `
  SELECT id FROM tenants WHERE account_id = ? ORDER BY created_at ASC, id ASC LIMIT 1
`;

export interface ZoteroPermissions {
  user: { library: boolean; write: boolean; files: boolean; notes: boolean };
  groups: Record<string, { library: boolean; write: boolean }>;
}

interface LibrarySummary {
  type: 'user' | 'group';
  id: string;
  name: string;
  permissions: { library: boolean; write: boolean; files?: boolean; notes?: boolean };
}

type KeyLookup =
  | { ok: true; userID: string; username: string; permissions: ZoteroPermissions }
  | { ok: false; kind: 'rejected' | 'unavailable' | 'malformed' };

class KeyringConfigError extends Error {}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function textResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function methodNotAllowed(allow: string): Response {
  return new Response('Method not allowed', {
    status: 405,
    headers: { allow, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function redirect(location: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 302,
    headers: { location, 'cache-control': 'no-store', ...extraHeaders },
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sessionSecret(env: Env): string {
  if (!env.GOOGLE_CLIENT_SECRET) throw new Error('GOOGLE_CLIENT_SECRET is not configured');
  return env.GOOGLE_CLIENT_SECRET;
}

function connectCallbackUri(env: Env): string {
  return new URL('/connect/callback', env.ISSUER).toString();
}

function base64Bytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * `ZOTERO_KEYRING` is the same secret the tenant gate reads: a JSON object
 * mapping key version to a base64-encoded 32-byte AES-256 secret. New writes
 * use the highest configured version; old credentials keep their own version.
 */
function parseKeyring(env: Env): { keys: MasterKeyring; version: number } {
  const raw = String(env.ZOTERO_KEYRING ?? '').trim();
  if (raw === '') throw new KeyringConfigError('ZOTERO_KEYRING is not set');

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KeyringConfigError('ZOTERO_KEYRING is not valid JSON');
  }
  const record = asRecord(parsed);
  if (record === null) throw new KeyringConfigError('ZOTERO_KEYRING must be a JSON object');

  const keys: Record<number, Uint8Array> = {};
  for (const [version, secret] of Object.entries(record)) {
    if (!/^[1-9]\d*$/.test(version)) throw new KeyringConfigError(`ZOTERO_KEYRING has an invalid version "${version}"`);
    if (typeof secret !== 'string') throw new KeyringConfigError(`ZOTERO_KEYRING version ${version} is not a string`);
    let bytes: Uint8Array;
    try {
      bytes = base64Bytes(secret);
    } catch {
      throw new KeyringConfigError(`ZOTERO_KEYRING version ${version} is not base64`);
    }
    if (bytes.byteLength !== 32)
      throw new KeyringConfigError(`ZOTERO_KEYRING version ${version} must decode to 32 bytes`);
    keys[Number(version)] = bytes;
  }
  const versions = Object.keys(keys).map(Number);
  if (versions.length === 0) throw new KeyringConfigError('ZOTERO_KEYRING is empty');
  return { keys, version: Math.max(...versions) };
}

function permissionsFrom(raw: unknown): ZoteroPermissions {
  const access = asRecord(raw);
  const user = asRecord(access?.user);
  const rawGroups = asRecord(access?.groups);
  const groups: Record<string, { library: boolean; write: boolean }> = {};
  if (rawGroups !== null) {
    for (const [id, value] of Object.entries(rawGroups)) {
      const entry = asRecord(value);
      groups[id] = { library: entry?.library === true, write: entry?.write === true };
    }
  }
  return {
    user: {
      library: user?.library === true,
      write: user?.write === true,
      files: user?.files === true,
      notes: user?.notes === true,
    },
    groups,
  };
}

/**
 * `GET /keys/current`. A key Zotero refuses is `rejected`; anything else that
 * is not a readable key document is `unavailable` or `malformed`, and none of
 * them stores anything. Zotero answers 401 for some refusals and 403 for
 * others; both mean the key was not accepted.
 */
async function validateKey(key: string): Promise<KeyLookup> {
  let response: Response;
  try {
    response = await fetch(`${ZOTERO_API}/keys/current`, {
      method: 'GET',
      headers: {
        'Zotero-API-Version': ZOTERO_API_VERSION,
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
    });
  } catch {
    return { ok: false, kind: 'unavailable' };
  }
  if (response.status === 401 || response.status === 403) return { ok: false, kind: 'rejected' };
  if (!response.ok) return { ok: false, kind: 'unavailable' };

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, kind: 'unavailable' };
  }
  const record = asRecord(body);
  const rawUserID = record?.userID;
  if (rawUserID === undefined || !/^\d+$/.test(String(rawUserID))) return { ok: false, kind: 'malformed' };

  return {
    ok: true,
    userID: String(rawUserID),
    username: typeof record?.username === 'string' ? record.username : '',
    permissions: permissionsFrom(record?.access),
  };
}

interface ZoteroGroup {
  id: string;
  name: string;
}

async function fetchGroups(key: string, userID: string): Promise<ZoteroGroup[] | null> {
  let response: Response;
  try {
    response = await fetch(`${ZOTERO_API}/users/${userID}/groups?limit=100`, {
      method: 'GET',
      headers: {
        'Zotero-API-Version': ZOTERO_API_VERSION,
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  if (!Array.isArray(body)) return null;

  const groups: ZoteroGroup[] = [];
  for (const row of body) {
    const record = asRecord(row);
    if (record === null) continue;
    if (typeof record.id !== 'string' && typeof record.id !== 'number') continue;
    const data = asRecord(record.data);
    groups.push({ id: String(record.id), name: typeof data?.name === 'string' ? data.name : '' });
  }
  return groups;
}

function librariesFrom(
  permissions: ZoteroPermissions,
  userID: string,
  username: string,
  groups: ZoteroGroup[],
): LibrarySummary[] {
  const libraries: LibrarySummary[] = [];
  if (permissions.user.library) {
    libraries.push({
      type: 'user',
      id: userID,
      name: username,
      permissions: { ...permissions.user },
    });
  }
  for (const group of groups) {
    const groupPermissions = permissions.groups[group.id] ?? permissions.groups.all;
    if (groupPermissions?.library !== true) continue;
    libraries.push({
      type: 'group',
      id: group.id,
      name: group.name,
      permissions: { library: true, write: groupPermissions.write },
    });
  }
  return libraries;
}

async function tenantForAccount(db: D1Database, accountId: number): Promise<Tenant | null> {
  const row = await db.prepare(TENANT_ID_BY_ACCOUNT).bind(accountId).first<{ id: string }>();
  if (row === null) return null;
  return new TenantsRepository(db).getTenant(row.id);
}

async function ensureTenant(env: Env, accountId: number): Promise<Tenant> {
  const existing = await tenantForAccount(env.DB, accountId);
  if (existing !== null) return existing;

  const repository = new TenantsRepository(env.DB);
  try {
    return await repository.createTenant({ id: `acct_${accountId}`, accountId });
  } catch (error) {
    const raced = await tenantForAccount(env.DB, accountId);
    if (raced !== null) return raced;
    throw error;
  }
}

/**
 * Replace the tenant's credential in one transaction. The table is one row per
 * tenant, and a reconnect must not lose the old key before the new one is
 * stored, so both statements go through D1's batch.
 */
async function replaceCredential(
  env: Env,
  tenantId: string,
  zoteroUserId: string,
  plaintext: string,
  keyring: { keys: MasterKeyring; version: number },
): Promise<void> {
  const encrypted = await encryptKey({
    plaintext,
    tenantId,
    keyVersion: keyring.version,
    masterKeys: keyring.keys,
  });
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM zotero_credentials WHERE tenant_id = ?').bind(tenantId),
    env.DB.prepare(SQL.insertCredential).bind(
      tenantId,
      zoteroUserId,
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.keyVersion,
      now,
      now,
    ),
  ]);
}

async function handleSignIn(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  const { state, nonce } = await signConnectState(sessionSecret(env));
  return redirect(
    googleAuthorizeUrl({
      clientId: env.GOOGLE_CLIENT_ID,
      redirectUri: connectCallbackUri(env),
      state,
      nonce,
    }),
  );
}

async function handleCallback(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  const url = new URL(request.url);
  const stateParam = url.searchParams.get('state');
  if (!stateParam) return textResponse(400, 'The sign-in callback carried no state. Start again.');

  const nonce = await verifyConnectState(sessionSecret(env), stateParam);
  if (nonce === null) return textResponse(400, 'This sign-in could not be verified. Start again.');

  if (url.searchParams.has('error')) return textResponse(400, 'Sign-in was cancelled.');

  const code = url.searchParams.get('code');
  if (!code) return textResponse(400, 'The sign-in callback carried no code. Start again.');

  let identity: { subject: string; email: string };
  try {
    const idToken = await exchangeGoogleCode({
      code,
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      redirectUri: connectCallbackUri(env),
    });
    identity = await verifyGoogleIdToken({
      idToken,
      clientId: env.GOOGLE_CLIENT_ID,
      nonce,
    });
  } catch (error) {
    if (error instanceof GoogleAuthError) return textResponse(400, error.message);
    throw error;
  }

  const account = await new AccountsRepository(env.DB).upsertAccount({
    authIssuer: GOOGLE_ISSUER,
    authSubject: identity.subject,
    email: identity.email,
  });

  const cookie = sessionCookie(await createSessionValue(sessionSecret(env), account.id));
  return redirect(new URL('/connect', env.ISSUER).toString(), {
    'set-cookie': cookie,
    'referrer-policy': 'no-referrer',
  });
}

async function handleKey(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const accountId = await sessionAccountId(request, sessionSecret(env));
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Send a JSON object with a "key" field.' }, 400);
  }
  const submitted = asRecord(body)?.key;
  if (typeof submitted !== 'string') return json({ error: 'Send a JSON object with a "key" field.' }, 400);

  const key = submitted.trim();
  if (!KEY_SHAPE.test(key)) return json({ error: 'That does not look like a Zotero API key.' }, 400);

  const lookup = await validateKey(key);
  if (!lookup.ok) {
    if (lookup.kind === 'rejected') return json({ error: 'Zotero did not accept that key.' }, 422);
    if (lookup.kind === 'malformed') {
      return json({ error: 'Zotero returned an unreadable answer. Nothing was stored.' }, 502);
    }
    return json({ error: 'Zotero did not answer. Nothing was stored.' }, 502);
  }

  if (lookup.permissions.user.library !== true) {
    return json({ error: 'That key has no access to your personal library.' }, 422);
  }

  let keyring: { keys: MasterKeyring; version: number };
  try {
    keyring = parseKeyring(env);
  } catch (error) {
    if (error instanceof KeyringConfigError) return json({ error: 'Key storage is not configured.' }, 500);
    throw error;
  }

  const tenant = await ensureTenant(env, accountId);
  await replaceCredential(env, tenant.id, lookup.userID, key, keyring);

  return json({ connected: true, zoteroUserId: lookup.userID, permissions: lookup.permissions });
}

async function handleState(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  const accountId = await sessionAccountId(request, sessionSecret(env));
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);

  const tenant = await tenantForAccount(env.DB, accountId);
  if (tenant === null) return json({ connected: false, permissions: null, libraries: [] });

  const credential = await new TenantsRepository(env.DB).getActiveCredential(tenant.id);
  if (credential === null) return json({ connected: false, permissions: null, libraries: [] });

  let keyring: { keys: MasterKeyring; version: number };
  try {
    keyring = parseKeyring(env);
  } catch (error) {
    if (error instanceof KeyringConfigError) return json({ error: 'Key storage is not configured.' }, 500);
    throw error;
  }

  const decrypted = await decryptKey({
    ciphertext: credential.ciphertext,
    iv: credential.iv,
    tenantId: tenant.id,
    keyVersion: credential.keyVersion,
    masterKeys: keyring.keys,
  });
  if (!decrypted.ok) {
    return json({
      connected: true,
      zoteroUserId: credential.zoteroUserId,
      permissions: null,
      libraries: [],
      error: 'The stored key could not be opened. Reconnect it.',
    });
  }

  const lookup = await validateKey(decrypted.plaintext);
  if (!lookup.ok) {
    if (lookup.kind === 'rejected') {
      return json({
        connected: true,
        zoteroUserId: credential.zoteroUserId,
        permissions: null,
        libraries: [],
        error: 'Zotero did not accept the stored key. Reconnect it.',
      });
    }
    return json({ error: 'Zotero did not answer. Try again.' }, 502);
  }

  const groups = await fetchGroups(decrypted.plaintext, lookup.userID);
  if (groups === null) return json({ error: 'Zotero did not answer. Try again.' }, 502);

  return json({
    connected: true,
    zoteroUserId: lookup.userID,
    permissions: lookup.permissions,
    libraries: librariesFrom(lookup.permissions, lookup.userID, lookup.username, groups),
  });
}

async function handleDisconnect(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const accountId = await sessionAccountId(request, sessionSecret(env));
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);

  const tenant = await tenantForAccount(env.DB, accountId);
  if (tenant !== null) {
    await env.DB.prepare('DELETE FROM zotero_credentials WHERE tenant_id = ?').bind(tenant.id).run();
  }

  return new Response(JSON.stringify({ connected: false }), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': clearedSessionCookie(),
    },
  });
}

/** The Connect page's own session check: no cookie, no page. */
async function handleConnectRoot(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  const accountId = await sessionAccountId(request, sessionSecret(env));
  if (accountId === null) return redirect('/connect/signin');

  return json({ signedIn: true });
}

/** Every `/connect` route. The caller checks the prefix before dispatching. */
export async function handleConnect(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  switch (pathname) {
    case '/connect':
      return handleConnectRoot(request, env);
    case '/connect/signin':
      return handleSignIn(request, env);
    case '/connect/callback':
      return handleCallback(request, env);
    case '/connect/key':
      return handleKey(request, env);
    case '/connect/state':
      return handleState(request, env);
    case '/connect/disconnect':
      return handleDisconnect(request, env);
    default:
      return textResponse(404, 'Not found');
  }
}
