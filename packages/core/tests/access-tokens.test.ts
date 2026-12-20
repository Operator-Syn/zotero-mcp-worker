import { env } from 'cloudflare:test';
import { ACCESS_TOKEN_LIMIT, ACCESS_TOKEN_USED_STEP_MS, TenantsRepository } from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../migrations/0001_tenants.sql?raw';
import migration0002 from '../migrations/0002_tenant_tokens.sql?raw';
import migration0003 from '../migrations/0003_tenant_boost.sql?raw';
import migration0010 from '../migrations/0010_access_tokens.sql?raw';

/**
 * The self-service access tokens against the real schema (issue #83). `0010` adds `id`, `label` and `last_used_at` to
 * the table the hand-provisioned pilot token lives in, so these cases also prove the two kinds do not disturb each
 * other. D1 storage persists across tests in this runtime, so each case starts from an empty database.
 */

const db = env.DB;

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
    db.prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  for (const migration of [migration0001, migration0002, migration0003, migration0010]) {
    await db.batch(statements(migration).map((statement) => db.prepare(statement)));
  }
}

async function tenant(repository: TenantsRepository, subject: string): Promise<string> {
  const account = await repository.createAccount({ authIssuer: 'https://accounts.google.com', authSubject: subject });
  return (await repository.createTenant({ id: `acct_${account.id}`, accountId: account.id })).id;
}

let sequence = 0;
function input(tenantId: string, label = 'agent') {
  sequence += 1;
  return { tenantId, tokenHash: `hash-${sequence}`, id: `id${String(sequence).padStart(14, '0')}`, label };
}

describe('access tokens', () => {
  beforeEach(resetSchema);

  it('stores a token and finds its tenant by hash, marked as self-service', async () => {
    const repository = new TenantsRepository(db);
    const tenantId = await tenant(repository, 'a');
    const made = input(tenantId, 'Claude Desktop');

    const created = await repository.createAccessToken(made);
    expect(created).toMatchObject({ id: made.id, label: 'Claude Desktop', lastUsedAt: null });

    const found = await repository.findTenantByTokenHash(made.tokenHash);
    expect(found?.tenant.id).toBe(tenantId);
    expect(found).toMatchObject({ selfService: true, lastUsedAt: null });
  });

  it('a hand-provisioned token is not self-service, is not listed and does not count against the limit', async () => {
    const repository = new TenantsRepository(db);
    const tenantId = await tenant(repository, 'a');
    await repository.createTenantToken({ tenantId, tokenHash: 'pilot-hash' });

    expect((await repository.findTenantByTokenHash('pilot-hash'))?.selfService).toBe(false);
    expect(await repository.listAccessTokens(tenantId)).toEqual([]);
    for (let index = 0; index < ACCESS_TOKEN_LIMIT; index += 1) {
      expect(await repository.createAccessToken(input(tenantId))).not.toBeNull();
    }
  });

  it('refuses the token past the limit, and two requests for the last place cannot both have it', async () => {
    const repository = new TenantsRepository(db);
    const tenantId = await tenant(repository, 'a');
    for (let index = 0; index < ACCESS_TOKEN_LIMIT - 1; index += 1) await repository.createAccessToken(input(tenantId));

    const [one, two] = await Promise.all([
      repository.createAccessToken(input(tenantId)),
      repository.createAccessToken(input(tenantId)),
    ]);
    expect([one, two].filter((result) => result !== null)).toHaveLength(1);
    expect(await repository.listAccessTokens(tenantId)).toHaveLength(ACCESS_TOKEN_LIMIT);
    expect(await repository.createAccessToken(input(tenantId))).toBeNull();
  });

  it('the limit is per tenant', async () => {
    const repository = new TenantsRepository(db);
    const first = await tenant(repository, 'a');
    const second = await tenant(repository, 'b');
    for (let index = 0; index < ACCESS_TOKEN_LIMIT; index += 1) await repository.createAccessToken(input(first));

    expect(await repository.createAccessToken(input(second))).not.toBeNull();
  });

  it('lists a tenant its own tokens oldest first, and nothing that could be turned back into one', async () => {
    const repository = new TenantsRepository(db);
    const mine = await tenant(repository, 'a');
    const theirs = await tenant(repository, 'b');
    await repository.createAccessToken({ ...input(mine, 'first'), createdAt: '2026-12-01T00:00:00.000Z' });
    await repository.createAccessToken({ ...input(mine, 'second'), createdAt: '2026-12-02T00:00:00.000Z' });
    await repository.createAccessToken(input(theirs, 'not mine'));

    const listed = await repository.listAccessTokens(mine);
    expect(listed.map((token) => token.label)).toEqual(['first', 'second']);
    expect(JSON.stringify(listed)).not.toContain('hash-');
  });

  it("revokes only the tenant's own token, and says whether anything went", async () => {
    const repository = new TenantsRepository(db);
    const mine = await tenant(repository, 'a');
    const theirs = await tenant(repository, 'b');
    const made = input(mine);
    const other = input(theirs);
    await repository.createAccessToken(made);
    await repository.createAccessToken(other);

    expect(await repository.revokeAccessToken(mine, other.id)).toBe(false);
    expect(await repository.findTenantByTokenHash(other.tokenHash)).not.toBeNull();
    expect(await repository.revokeAccessToken(mine, made.id)).toBe(true);
    expect(await repository.findTenantByTokenHash(made.tokenHash)).toBeNull();
    expect(await repository.revokeAccessToken(mine, made.id)).toBe(false);
  });

  it("deleting a tenant's access tokens leaves its pilot token and other tenants' tokens", async () => {
    const repository = new TenantsRepository(db);
    const mine = await tenant(repository, 'a');
    const theirs = await tenant(repository, 'b');
    await repository.createTenantToken({ tenantId: mine, tokenHash: 'pilot-hash' });
    await repository.createAccessToken(input(mine));
    await repository.createAccessToken(input(mine));
    const other = input(theirs);
    await repository.createAccessToken(other);

    expect(await repository.deleteAccessTokens(mine)).toBe(2);
    expect(await repository.findTenantByTokenHash('pilot-hash')).not.toBeNull();
    expect(await repository.findTenantByTokenHash(other.tokenHash)).not.toBeNull();
  });

  it('moves last use only when the stamp is older than the step, and never for a pilot token', async () => {
    const repository = new TenantsRepository(db);
    const tenantId = await tenant(repository, 'a');
    const made = input(tenantId);
    await repository.createAccessToken(made);
    await repository.createTenantToken({ tenantId, tokenHash: 'pilot-hash' });
    const now = 1_800_000_000_000;

    await repository.touchAccessToken(made.tokenHash, now);
    expect((await repository.findTenantByTokenHash(made.tokenHash))?.lastUsedAt).toBe(now);

    await repository.touchAccessToken(made.tokenHash, now + ACCESS_TOKEN_USED_STEP_MS - 1);
    expect((await repository.findTenantByTokenHash(made.tokenHash))?.lastUsedAt).toBe(now);

    await repository.touchAccessToken(made.tokenHash, now + ACCESS_TOKEN_USED_STEP_MS);
    expect((await repository.findTenantByTokenHash(made.tokenHash))?.lastUsedAt).toBe(now + ACCESS_TOKEN_USED_STEP_MS);

    await repository.touchAccessToken('pilot-hash', now);
    expect((await repository.findTenantByTokenHash('pilot-hash'))?.lastUsedAt).toBeNull();
  });

  it('an id is unique, so two tokens cannot answer to one revoke', async () => {
    const repository = new TenantsRepository(db);
    const tenantId = await tenant(repository, 'a');
    const made = input(tenantId);
    await repository.createAccessToken(made);

    await expect(repository.createAccessToken({ ...input(tenantId), id: made.id })).rejects.toThrow();
  });
});
