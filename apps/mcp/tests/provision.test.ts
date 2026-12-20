import { env } from 'cloudflare:test';
import { decryptKey, type MasterKeyring, TenantsRepository } from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../../../packages/core/migrations/0001_tenants.sql?raw';
import migration0002 from '../../../packages/core/migrations/0002_tenant_tokens.sql?raw';
import migration0003 from '../../../packages/core/migrations/0003_tenant_boost.sql?raw';
import migration0006 from '../../../packages/core/migrations/0006_usage_rate.sql?raw';
import migration0010 from '../../../packages/core/migrations/0010_access_tokens.sql?raw';
import { runProvision } from '../scripts/provision-tenant.mjs';

/**
 * Slice m1-provision: the operator's provisioning script.
 *
 * The assertions are on the captured output an operator would see, not on the
 * script's internals. Four things must hold: `--help` works with no environment
 * at all; a fixture-driven run emits statements that insert into the real schema
 * and whose ciphertext decrypts back to the customer key under the deployment
 * keyring; neither stream ever carries the Zotero key, the master secret or the
 * bearer token; and a key Zotero rejects exits non-zero without echoing the key
 * or any id from the rejection body.
 */

const db = env.DB as D1Database;

const TENANT = 'pilot-tenant';
const USER_ID = '424242';
/**
 * A shape that appears nowhere else in the output, so the "no plaintext key"
 * assertion is the only line that can fail when the script leaks it.
 */
const ZOTERO_KEY = 'zz9secretkey1234567890';
const TOKEN = 'f'.repeat(64);
const NOW = '2026-12-20T09:00:00.000Z';

/** 32 bytes, the AES-256 size `crypto.ts` requires. */
const KEYRING_BYTES = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const KEYRING: MasterKeyring = { 1: KEYRING_BYTES };
/** The same secret, base64, exactly as `ZOTERO_KEYRING` declares it. */
const MASTER_SECRET = btoa(String.fromCharCode(...KEYRING_BYTES));
const KEYRING_JSON = JSON.stringify({ 1: MASTER_SECRET });

const KEY_PATH = '/fixtures/customer.key';
const TOKEN_PATH = '/fixtures/customer.token';
const KEYS_PATH = '/fixtures/keys-current.json';

const KEYS_BODY = { userID: Number(USER_ID), username: 'pilot', access: { user: { library: true } } };

const BASE_ARGV = [
  '--tenant-id',
  TENANT,
  '--key-file',
  KEY_PATH,
  '--token-file',
  TOKEN_PATH,
  '--keys-current-json',
  KEYS_PATH,
];

interface ProvisionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface ProvisionOptions {
  argv?: string[];
  env?: Record<string, string | undefined>;
  readTextFile?: (path: string) => Promise<string>;
  fetchImpl?: (input: string, init?: object) => Promise<Response>;
  now?: () => string;
}

const provision = runProvision as unknown as (options: ProvisionOptions) => Promise<ProvisionResult>;

/** Every fixture the script may read, keyed by the path it asks for. */
function fixtures(overrides: Record<string, string> = {}): Map<string, string> {
  return new Map(
    Object.entries({
      [KEY_PATH]: ZOTERO_KEY,
      [TOKEN_PATH]: TOKEN,
      [KEYS_PATH]: JSON.stringify(KEYS_BODY),
      ...overrides,
    }),
  );
}

async function run(
  options: {
    argv?: string[];
    env?: Record<string, string | undefined>;
    files?: Record<string, string>;
    omit?: string[];
  } = {},
): Promise<ProvisionResult> {
  const files = fixtures(options.files);
  for (const path of options.omit ?? []) files.delete(path);
  return provision({
    argv: options.argv ?? BASE_ARGV,
    env: options.env ?? { ZOTERO_KEYRING: KEYRING_JSON },
    readTextFile: async (path) => {
      const value = files.get(path);
      if (value === undefined) throw new Error(`unexpected read of ${path}`);
      return value;
    },
    // The fixture seam is the only source of the /keys/current answer; a test
    // that accidentally reaches the network fails loudly here.
    fetchImpl: async () => {
      throw new Error('network access in a provisioning test');
    },
    now: () => NOW,
  });
}

async function sha256Hex(value: string): Promise<string> {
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

async function resetSchema(): Promise<void> {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS usage_rate'),
    db.prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  await db.batch(
    [
      ...statements(migration0001),
      ...statements(migration0003),
      ...statements(migration0002),
      ...statements(migration0010),
      ...statements(migration0006),
    ].map((sql) => db.prepare(sql)),
  );
}

beforeEach(async () => {
  await resetSchema();
});

describe('provision-tenant', () => {
  it('--help exits 0 with an empty environment', async () => {
    const result = await provision({ argv: ['--help'], env: {} });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage:');
    expect(result.stdout).toContain('--tenant-id');
    expect(result.stderr).toBe('');
  });

  it('emits rows that insert and decrypt back to the customer key', async () => {
    const result = await run();

    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);

    await db.batch(statements(result.stdout).map((sql) => db.prepare(sql)));

    const repository = new TenantsRepository(db);
    const tokenHash = await sha256Hex(TOKEN);
    const found = await repository.findTenantByTokenHash(tokenHash);

    expect(found?.tenant.id).toBe(TENANT);
    expect(found?.tenant.status).toBe('active');
    expect(found?.tenant.writesOptIn).toBe(false);

    const credential = await repository.getActiveCredential(TENANT);
    expect(credential?.zoteroUserId).toBe(USER_ID);
    expect(credential?.keyVersion).toBe(1);
    expect(credential?.lastValidatedAt).toBe(NOW);

    const opened = await decryptKey({
      ciphertext: credential?.ciphertext ?? '',
      iv: credential?.iv ?? '',
      tenantId: TENANT,
      keyVersion: credential?.keyVersion ?? 0,
      masterKeys: KEYRING,
    });
    expect(opened).toEqual({ ok: true, plaintext: ZOTERO_KEY });

    const account = await db
      .prepare('SELECT id, auth_issuer, auth_subject FROM accounts WHERE auth_subject = ?')
      .bind(TENANT)
      .first<{ id: number; auth_issuer: string; auth_subject: string }>();
    expect(account?.auth_issuer).toBe('pilot');
    expect(found?.tenant.accountId).toBe(account?.id);
  });

  it('prints no Zotero key, master secret or bearer token on either stream', async () => {
    const result = await run();

    for (const stream of [result.stdout, result.stderr]) {
      expect(stream).not.toContain(ZOTERO_KEY);
      expect(stream).not.toContain(MASTER_SECRET);
      expect(stream).not.toContain(KEYRING_JSON);
      expect(stream).not.toContain(TOKEN);
    }

    // The hash is the only token-derived value that may leave the process.
    expect(result.stdout).toContain(await sha256Hex(TOKEN));
  });

  it('refuses a key Zotero rejects without echoing it or the response body', async () => {
    const result = await run({
      files: {
        [KEYS_PATH]: JSON.stringify({
          status: 403,
          body: { userID: 987654, error: `invalid key ${ZOTERO_KEY} for user 987654` },
        }),
      },
    });

    expect(result.exitCode).not.toBe(0);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).not.toContain(ZOTERO_KEY);
    expect(output).not.toContain('987654');
    expect(output.toLowerCase()).toContain('rejected');
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
  });

  it('--dry-run mints no rows and reads no token', async () => {
    const result = await run({ argv: [...BASE_ARGV, '--dry-run'], omit: [TOKEN_PATH] });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('nothing was minted');
    expect(result.stdout).not.toContain('INSERT');

    const tokenCount = await db.prepare('SELECT COUNT(*) AS count FROM tenant_tokens').first<{ count: number }>();
    expect(tokenCount?.count).toBe(0);
  });

  it('refuses a token outside the 32-512 character window', async () => {
    for (const token of ['a'.repeat(31), 'a'.repeat(513)]) {
      const result = await run({ files: { [TOKEN_PATH]: token } });

      expect(result.exitCode).toBe(2);
      expect(result.stdout).not.toContain('INSERT');
      expect(result.stderr).toContain('the token file must hold 32-512 characters');
      expect(result.stderr).toContain('openssl rand -hex 32 makes 64');
      expect(result.stderr.trim().split('\n')).toHaveLength(1);
    }
  });

  it('refuses an unreadable key or token file instead of failing unexpectedly', async () => {
    const key = await run({ omit: [KEY_PATH] });
    expect(key.exitCode).toBe(2);
    expect(key.stdout).toBe('');
    expect(key.stderr).toContain(`--key-file ${KEY_PATH} is not readable`);
    expect(key.stderr.trim().split('\n')).toHaveLength(1);

    const token = await run({ omit: [TOKEN_PATH] });
    expect(token.exitCode).toBe(2);
    expect(token.stdout).toBe('');
    expect(token.stderr).toContain(`--token-file ${TOKEN_PATH} is not readable`);
    expect(token.stderr.trim().split('\n')).toHaveLength(1);
  });

  it('refuses a missing or malformed tenant id, one line at a time', async () => {
    const missing = await run({ argv: BASE_ARGV.slice(2) });
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain('--tenant-id is required');
    expect(missing.stderr.trim().split('\n')).toHaveLength(1);

    const malformed = await run({
      argv: ['--tenant-id', 'bad id; DROP TABLE tenants', ...BASE_ARGV.slice(2)],
    });
    expect(malformed.exitCode).toBe(2);
    expect(malformed.stderr).toContain('--tenant-id must be');
    expect(malformed.stderr.trim().split('\n')).toHaveLength(1);
  });

  it('refuses an absent keyring with a configuration line, not a stack trace', async () => {
    const result = await run({ env: {} });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('ZOTERO_KEYRING is not set');
    expect(result.stderr).not.toContain('    at ');
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
  });
});
