import { env as testEnv } from 'cloudflare:test';
import { AdmissionRepository, encryptKey, type MasterKeyring, type TenantStatus, TenantsRepository } from '@zmcp/core';
import { vi } from 'vitest';
import migration0001 from '../../../../packages/core/migrations/0001_tenants.sql?raw';
import migration0002 from '../../../../packages/core/migrations/0002_tenant_tokens.sql?raw';
import migration0003 from '../../../../packages/core/migrations/0003_tenant_boost.sql?raw';
import migration0004 from '../../../../packages/core/migrations/0004_accounts.sql?raw';
import migration0005 from '../../../../packages/core/migrations/0005_credential_permissions.sql?raw';
import migration0006 from '../../../../packages/core/migrations/0006_usage_rate.sql?raw';
import migration0007 from '../../../../packages/core/migrations/0007_audit_events.sql?raw';
import migration0008 from '../../../../packages/core/migrations/0008_donations.sql?raw';
import migration0009 from '../../../../packages/core/migrations/0009_connect_sessions.sql?raw';
import migration0010 from '../../../../packages/core/migrations/0010_access_tokens.sql?raw';
// Two files share the 0011 prefix: a concurrent merge applied both to remote D1, and renaming
// either would make wrangler replay it against a table that already exists.
import migration0011Donation from '../../../../packages/core/migrations/0011_donation_invoices.sql?raw';
import migration0012 from '../../../../packages/core/migrations/0012_audit_credential_rotated.sql?raw';
import migration0013 from '../../../../packages/core/migrations/0013_admissions.sql?raw';
import migration0014 from '../../../../packages/core/migrations/0014_usage_notices.sql?raw';
import migration0015FileLinks from '../../../../packages/core/migrations/0015_file_links.sql?raw';
import migration0016 from '../../../../packages/core/migrations/0016_tenant_suspension_note.sql?raw';
import migration0017 from '../../../../packages/core/migrations/0017_audit_suspension.sql?raw';
import migration0018 from '../../../../packages/core/migrations/0018_donation_invoices_currency_and_state.sql?raw';
import migration0019 from '../../../../packages/core/migrations/0019_donation_invoice_expiry.sql?raw';
import migration0020 from '../../../../packages/core/migrations/0020_donation_idempotency_key.sql?raw';
import migration0021 from '../../../../packages/core/migrations/0021_email_log.sql?raw';
import migration0022 from '../../../../packages/core/migrations/0022_donation_codes.sql?raw';
import migration0023 from '../../../../packages/core/migrations/0023_kofi_donations.sql?raw';
import migration0024 from '../../../../packages/core/migrations/0024_kofi_donation_claims.sql?raw';
import migration0025 from '../../../../packages/core/migrations/0025_donation_codes_kofi.sql?raw';
import migration0026 from '../../../../packages/core/migrations/0026_kofi_claim_email_state.sql?raw';
import migration0027 from '../../../../packages/core/migrations/0027_email_consent.sql?raw';
import migration0028 from '../../../../packages/core/migrations/0028_account_deletion.sql?raw';
import migration0029 from '../../../../packages/core/migrations/0029_account_deletion_purge_claim.sql?raw';
import worker from '../../src/index';

/**
 * The two-tenant harness for `tests/isolation`.
 *
 * One recording `fetch` stub is the only upstream. It answers `/keys/current`,
 * `/users/<id>/groups` and library paths from a per-tenant fixture, records
 * every request's method, URL and `Zotero-API-Key`, and throws on any request
 * whose key does not belong to the fixture whose path it names. A test that
 * expects a refusal therefore fails loudly if the refusal fetches anyway, and a
 * cross-tenant request fails loudly instead of reaching past the stub.
 */

export interface KeyPermissions {
  library?: boolean;
  files?: boolean;
  notes?: boolean;
  write?: boolean;
}

export interface Fixture {
  /** Tenant row id, also the R2 namespace segment. */
  id: string;
  /** Opaque bearer token issued for this tenant. */
  token: string;
  /** The Zotero account the key belongs to. Distinct per tenant. */
  zoteroUserId: string;
  /** The plaintext Zotero key; never stored in the repository in this form. */
  key: string;
  username: string;
  access: {
    user?: KeyPermissions;
    /** Group id -> permissions. `all` is Zotero's wildcard grant. */
    groups?: Record<string, KeyPermissions>;
  };
  /** `/users/<id>/groups` membership; names live here, not in `access`. */
  groups: { id: string; name: string }[];
  status?: TenantStatus;
  writesOptIn?: boolean;
  /** `plain` stores a decryptable key; `bogus` stores an unopenable row; `null` stores none. */
  credential?: 'plain' | 'bogus' | null;
  revoked?: boolean;
}

export function tenantA(overrides: Partial<Fixture> = {}): Fixture {
  return {
    id: 'tenant-a',
    token: 'token-tenant-a',
    zoteroUserId: '1001',
    key: 'zotero-key-tenant-a',
    username: 'Alice',
    access: {
      user: { library: true, files: true, notes: true, write: true },
      groups: { '111': { library: true, write: false } },
    },
    groups: [{ id: '111', name: 'Lab' }],
    status: 'active',
    writesOptIn: false,
    credential: 'plain',
    ...overrides,
  };
}

export function tenantB(overrides: Partial<Fixture> = {}): Fixture {
  return {
    id: 'tenant-b',
    token: 'token-tenant-b',
    zoteroUserId: '2002',
    key: 'zotero-key-tenant-b',
    username: 'Bob',
    access: {
      user: { library: true, files: true, notes: true, write: true },
      groups: { '222': { library: true, write: false } },
    },
    groups: [{ id: '222', name: 'Lab' }],
    status: 'active',
    writesOptIn: false,
    credential: 'plain',
    ...overrides,
  };
}

export const TEST_ENV = testEnv as unknown as Env;
export const OPERATOR_TOKEN = String(TEST_ENV.MCP_AUTH_TOKEN);
export const KEYRING_JSON = String(TEST_ENV.ZOTERO_KEYRING);
/** The one keyring secret as configured for the test runtime (base64). */
export const MASTER_SECRET_BASE64 = String((JSON.parse(KEYRING_JSON) as Record<string, string>)[1] ?? '');
const KEYRING: MasterKeyring = Object.fromEntries(
  Object.entries(JSON.parse(KEYRING_JSON) as Record<string, string>).map(([version, secret]) => [
    Number(version),
    Uint8Array.from(atob(secret), (char) => char.charCodeAt(0)),
  ]),
);

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

export function db(): D1Database {
  return TEST_ENV.DB;
}

function repository(): TenantsRepository {
  return new TenantsRepository(db());
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** D1 survives between tests in this runtime, so every test starts from no schema. */
export async function resetSchema(): Promise<void> {
  await db().batch([
    db().prepare('DROP TABLE IF EXISTS email_log'),
    db().prepare('DROP TABLE IF EXISTS email_unsubscribe_tokens'),
    db().prepare('DROP TABLE IF EXISTS email_consent'),
    db().prepare('DROP TABLE IF EXISTS connect_sessions'),
    db().prepare('DROP TABLE IF EXISTS connect_states'),
    db().prepare('DROP TABLE IF EXISTS donation_codes'),
    db().prepare('DROP TABLE IF EXISTS kofi_donations'),
    db().prepare('DROP TABLE IF EXISTS usage_notices'),
    db().prepare('DROP TABLE IF EXISTS tenant_admissions'),
    db().prepare('DROP TABLE IF EXISTS donation_invoices'),
    db().prepare('DROP TABLE IF EXISTS file_links'),
    db().prepare('DROP TABLE IF EXISTS donation_events'),
    db().prepare('DROP TABLE IF EXISTS audit_events'),
    db().prepare('DROP TABLE IF EXISTS usage_rate'),
    db().prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db().prepare('DROP TABLE IF EXISTS usage_daily'),
    db().prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db().prepare('DROP TABLE IF EXISTS tenants'),
    db().prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  const schema = [
    ...statements(migration0001),
    ...statements(migration0004),
    ...statements(migration0002),
    ...statements(migration0010),
    ...statements(migration0003),
    ...statements(migration0005),
    ...statements(migration0006),
    ...statements(migration0007),
    ...statements(migration0008),
    ...statements(migration0011Donation),
    ...statements(migration0015FileLinks),
    ...statements(migration0012),
    ...statements(migration0013),
    ...statements(migration0014),
    ...statements(migration0016),
    ...statements(migration0017),
    ...statements(migration0009),
    ...statements(migration0018),
    ...statements(migration0019),
    ...statements(migration0020),
    ...statements(migration0021),
    ...statements(migration0022),
    ...statements(migration0023),
    ...statements(migration0024),
    ...statements(migration0025),
    ...statements(migration0026),
    ...statements(migration0027),
    ...statements(migration0028),
    ...statements(migration0029),
  ];
  await db().batch(schema.map((sql) => db().prepare(sql)));
}

/**
 * Create the account, tenant, token and credential row for one fixture.
 *
 * `admitted` defaults to true: every existing case describes a tenant that was
 * in the product, and the migration's backfill is what would have admitted it.
 * A case about the admission refusal passes `{ admitted: false }`, which is the
 * only way a fixture represents someone the operator has not let in.
 */
export async function seed(fixture: Fixture, options: { admitted?: boolean } = {}): Promise<void> {
  const repo = repository();
  const account = await repo.createAccount({
    authIssuer: 'https://auth.example',
    authSubject: `subject-${fixture.id}`,
  });
  await repo.createTenant({
    id: fixture.id,
    accountId: account.id,
    status: fixture.status ?? 'active',
    writesOptIn: fixture.writesOptIn === true,
  });
  await repo.createTenantToken({ tenantId: fixture.id, tokenHash: await sha256Hex(fixture.token) });
  if (options.admitted !== false) {
    await new AdmissionRepository(db()).admit({ tenantId: fixture.id, at: Date.now(), by: 'test' });
  }

  const credential = fixture.credential === undefined ? 'plain' : fixture.credential;
  if (credential === 'plain') {
    const encrypted = await encryptKey({
      plaintext: fixture.key,
      tenantId: fixture.id,
      keyVersion: 1,
      masterKeys: KEYRING,
    });
    await repo.createCredential({
      tenantId: fixture.id,
      zoteroUserId: fixture.zoteroUserId,
      ciphertext: encrypted.ciphertext,
      iv: encrypted.iv,
      keyVersion: encrypted.keyVersion,
    });
  } else if (credential === 'bogus') {
    await repo.createCredential({
      tenantId: fixture.id,
      zoteroUserId: fixture.zoteroUserId,
      ciphertext: btoa('this is not a valid AES-GCM ciphertext, only a row'),
      iv: btoa('0123456789ab'),
      keyVersion: 1,
    });
  }
  if (fixture.revoked === true) await repo.revokeCredential(fixture.id);
}

/** The credential row as stored, including `revokedAt`. */
export async function credentialOf(tenantId: string) {
  return repository().getCredential(tenantId);
}

/** Move one tenant's ciphertext into another tenant's row: the row-level attack of plan row 18. */
export async function moveCredential(from: string, to: string): Promise<void> {
  const source = await repository().getCredential(from);
  if (source === null) throw new Error(`no credential row for ${from}`);
  await db()
    .prepare('UPDATE zotero_credentials SET ciphertext = ?, iv = ?, key_version = ? WHERE tenant_id = ?')
    .bind(source.ciphertext, source.iv, source.keyVersion, to)
    .run();
}

// ---------------------------------------------------------------------------
// The recording fetch stub
// ---------------------------------------------------------------------------

export interface UpstreamCall {
  method: string;
  url: URL;
  /** `Zotero-API-Key`, or null for the renderer (which carries no Zotero key). */
  key: string | null;
  body: unknown;
}

let calls: UpstreamCall[] = [];

export function upstreamCalls(): UpstreamCall[] {
  return calls;
}

export function resetCalls(): void {
  calls = [];
}

export function zoteroCalls(): UpstreamCall[] {
  return calls.filter((call) => call.url.hostname === 'api.zotero.org');
}

/** Requests that address a library, i.e. everything except the two metadata endpoints. */
export function libraryCalls(): UpstreamCall[] {
  return zoteroCalls()
    .filter((call) => !/^\/keys\/current$/.test(call.url.pathname))
    .filter((call) => !/^\/users\/\d+\/groups$/.test(call.url.pathname));
}

/** Every POST/PATCH/DELETE the Worker sent to Zotero. */
export function mutationCalls(): UpstreamCall[] {
  return zoteroCalls().filter((call) => call.method !== 'GET');
}

export function stubUpstream(handler: (call: UpstreamCall) => Response | Promise<Response>): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      const rawBody = typeof init?.body === 'string' ? init.body : undefined;
      const call: UpstreamCall = {
        method: init?.method ?? 'GET',
        url,
        key: headers.get('Zotero-API-Key'),
        body: rawBody === undefined ? undefined : safeJson(rawBody),
      };
      calls.push(call);
      return handler(call);
    }),
  );
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function unexpected(call: UpstreamCall): Error {
  return new Error(`unexpected upstream request: ${call.method} ${call.url.href}`);
}

function metadataBody(fixture: Fixture): Record<string, unknown> {
  return {
    userID: Number(fixture.zoteroUserId),
    username: fixture.username,
    access: fixture.access,
  };
}

export interface WorldOptions {
  /** Override `/keys/current` for one fixture (row 17 flips this mid-test). */
  keysCurrent?: (fixture: Fixture, call: UpstreamCall) => Response | Promise<Response> | undefined;
  /** Override `/users/<id>/groups`. */
  groups?: (fixture: Fixture, call: UpstreamCall) => Response | Promise<Response> | undefined;
  /** Answer a library path. Returning undefined is a loud failure. */
  library?: (call: UpstreamCall, fixture: Fixture) => Response | Promise<Response> | undefined;
  /** Answer the page renderer, the only non-Zotero upstream. */
  render?: (call: UpstreamCall) => Response | Promise<Response> | undefined;
  /** Artificial latency, so concurrent requests interleave (row 16). */
  delay?: (call: UpstreamCall) => number;
}

/**
 * A stub that answers the two metadata endpoints from each fixture and routes
 * every library path through `options.library`. A key presented for a path it
 * does not own throws, so a cross-tenant leak is a named test failure rather
 * than a skipped assertion.
 */
export function stubWorld(fixtures: Fixture[], options: WorldOptions = {}): void {
  const byKey = new Map(fixtures.map((fixture) => [fixture.key, fixture]));
  stubUpstream(async (call) => {
    if (options.delay !== undefined) {
      const wait = options.delay(call);
      if (wait > 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, wait);
        await promise;
      }
    }
    if (call.url.hostname !== 'api.zotero.org') {
      if (options.render !== undefined) {
        const answer = await options.render(call);
        if (answer !== undefined) return answer;
      }
      throw unexpected(call);
    }

    const fixture = call.key === null ? undefined : byKey.get(call.key);
    if (fixture === undefined) {
      throw new Error(`unexpected Zotero key on ${call.method} ${call.url.pathname}`);
    }

    const path = call.url.pathname;
    if (path === '/keys/current') {
      const answer = await options.keysCurrent?.(fixture, call);
      return answer ?? Response.json(metadataBody(fixture));
    }

    const groups = /^\/users\/(\d+)\/groups$/.exec(path);
    if (groups !== null) {
      if (groups[1] !== fixture.zoteroUserId) {
        throw new Error(`fixture ${fixture.id} key used for /users/${groups[1]}/groups`);
      }
      const answer = await options.groups?.(fixture, call);
      return (
        answer ?? Response.json(fixture.groups.map((group) => ({ id: Number(group.id), data: { name: group.name } })))
      );
    }

    const library = /^\/(users|groups)\/(\d+)(?:\/.*)?$/.exec(path);
    if (library === null) throw unexpected(call);
    const [, kind, id] = library;
    if (kind === 'users' && id !== fixture.zoteroUserId) {
      throw new Error(`fixture ${fixture.id} key used for /users/${id}`);
    }
    if (kind === 'groups' && !fixture.groups.some((group) => group.id === id)) {
      throw new Error(`fixture ${fixture.id} key used for /groups/${id}`);
    }
    const answer = await options.library?.(call, fixture);
    if (answer !== undefined) return answer;
    throw unexpected(call);
  });
}

// ---------------------------------------------------------------------------
// Requests and responses
// ---------------------------------------------------------------------------

const MCP_URL = 'https://example.com/mcp';

export function tenantEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...(TEST_ENV as unknown as Record<string, unknown>),
    TENANCY_MODE: 'on',
    ZOTERO_KEYRING: KEYRING_JSON,
    ...overrides,
  } as unknown as Env;
}

export interface JsonRpcCall {
  jsonrpc: '2.0';
  id: string | number | null;
  method: string;
  params: Record<string, unknown>;
}

export function rpc(id: string | number | null, method: string, params: Record<string, unknown> = {}): JsonRpcCall {
  return { jsonrpc: '2.0', id, method, params };
}

export function toolRpc(id: string | number | null, name: string, args: Record<string, unknown> = {}): JsonRpcCall {
  return rpc(id, 'tools/call', { name, arguments: args });
}

export function post(payload: unknown, token: string | null, headers: Record<string, string> = {}): Request {
  return new Request(MCP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

export function toolRequest(
  name: string,
  args: Record<string, unknown>,
  token: string | null,
  headers: Record<string, string> = {},
): Request {
  return post(toolRpc(1, name, args), token, headers);
}

export function invoke(request: Request, e: Env = tenantEnv()): Promise<Response> {
  return worker.fetch(request, e as never, CTX);
}

export function runTool(
  name: string,
  args: Record<string, unknown>,
  token: string | null,
  e: Env = tenantEnv(),
): Promise<Response> {
  return invoke(toolRequest(name, args, token), e);
}

export interface ParsedBody {
  result?: { content?: { type: string; text?: string }[]; isError?: boolean };
  error?: string | { code: number; message: string };
}

export async function bodyOf(response: Response): Promise<ParsedBody> {
  return (await response.json()) as ParsedBody;
}

export async function toolText(response: Response): Promise<string> {
  const body = await bodyOf(response);
  return body.result?.content?.find((block) => block.type === 'text')?.text ?? '';
}

export async function toolOutcome(response: Response): Promise<{ isError: boolean; text: string }> {
  const body = await bodyOf(response);
  return {
    isError: body.result?.isError === true,
    text: body.result?.content?.find((block) => block.type === 'text')?.text ?? '',
  };
}

/** A gate refusal is `{error: string}`; a JSON-RPC error is `{error: {message}}`. */
export async function refusalText(response: Response): Promise<string> {
  const body = await bodyOf(response);
  return typeof body.error === 'string' ? body.error : (body.error?.message ?? '');
}

// ---------------------------------------------------------------------------
// R2 and console
// ---------------------------------------------------------------------------

export async function clearPdfObjects(): Promise<void> {
  const bucket = TEST_ENV.PDF_BUCKET;
  for (const prefix of ['pdfs/', 'tenants/']) {
    const existing = await bucket.list({ prefix });
    for (const object of existing.objects) await bucket.delete(object.key);
  }
}

export function pdfBucket(): R2Bucket {
  return TEST_ENV.PDF_BUCKET;
}

export interface ConsoleCapture {
  lines: string[];
  restore(): void;
}

/** Record everything written to `console.*`; a leak in a log line then has an assertion. */
export function captureConsole(): ConsoleCapture {
  const lines: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' '));
    }),
  );
  return {
    lines,
    restore() {
      for (const spy of spies) spy.mockRestore();
    },
  };
}
