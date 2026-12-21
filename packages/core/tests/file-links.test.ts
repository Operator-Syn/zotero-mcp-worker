import { env } from 'cloudflare:test';
import { FILE_LINK_SQL, FILE_LINK_TTL_MS, FileLinksRepository } from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0015 from '../migrations/0015_file_links.sql?raw';

/** The download-link record against the real schema (issue #90). Each case starts from an empty table. */

const db = env.DB;
const NOW = 1_800_000_000_000;

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

beforeEach(async () => {
  await db.batch([db.prepare('DROP TABLE IF EXISTS file_links')]);
  await db.batch(statements(migration0015).map((statement) => db.prepare(statement)));
});

const link = (over: Partial<{ tokenHash: string; tenantId: string; objectKey: string; now: number }> = {}) => ({
  tokenHash: 'hash-1',
  tenantId: 'tenant-a',
  objectKey: 'tenants/tenant-a/pdfs/group-1/K/a.pdf',
  filename: 'a.pdf',
  now: NOW,
  ...over,
});

describe('file links', () => {
  it('stores a link for ten minutes and finds it by hash until then', async () => {
    const repository = new FileLinksRepository(db);
    const endsAt = await repository.create(link());
    expect(endsAt).toBe(NOW + FILE_LINK_TTL_MS);
    expect(FILE_LINK_TTL_MS).toBe(10 * 60 * 1000);

    expect(await repository.find('hash-1', NOW + 1)).toEqual({
      tenantId: 'tenant-a',
      objectKey: 'tenants/tenant-a/pdfs/group-1/K/a.pdf',
      filename: 'a.pdf',
      expiresAt: endsAt,
    });
    expect(await repository.find('hash-1', endsAt - 1)).not.toBeNull();
    // At the boundary it is over.
    expect(await repository.find('hash-1', endsAt)).toBeNull();
    expect(await repository.find('another-hash', NOW)).toBeNull();
  });

  it('drops links that have ended whenever a new one is made', async () => {
    const repository = new FileLinksRepository(db);
    await repository.create(link({ tokenHash: 'old' }));
    await repository.create(link({ tokenHash: 'new', now: NOW + FILE_LINK_TTL_MS + 1 }));

    const rows = await db.prepare('SELECT token_hash FROM file_links').all<{ token_hash: string }>();
    expect(rows.results.map((row) => row.token_hash)).toEqual(['new']);
  });

  it("deletes one tenant's links, live or ended, and no one else's", async () => {
    const repository = new FileLinksRepository(db);
    await repository.create(link({ tokenHash: 'a1' }));
    await repository.create(link({ tokenHash: 'a2' }));
    await repository.create(link({ tokenHash: 'b1', tenantId: 'tenant-b' }));

    expect(await repository.deleteForTenant('tenant-a')).toBe(2);
    expect(await repository.find('a1', NOW)).toBeNull();
    expect(await repository.find('b1', NOW)).not.toBeNull();
    expect(await repository.deleteForTenant('tenant-a')).toBe(0);
  });

  it('is keyed by the hash alone, so two links cannot share one', async () => {
    const repository = new FileLinksRepository(db);
    await repository.create(link());
    await expect(repository.create(link({ tenantId: 'tenant-b' }))).rejects.toThrow();
  });

  it('drops ended rows on demand, whoever they belong to, and keeps the live ones (#212)', async () => {
    const repository = new FileLinksRepository(db);
    await repository.create(link({ tokenHash: 'ended-a' }));
    await repository.create(link({ tokenHash: 'ended-b', tenantId: 'tenant-b' }));
    await repository.create(link({ tokenHash: 'live' }));
    // `create` sweeps at its own clock, so the ended rows are aged in place rather than inserted already old.
    await db
      .prepare('UPDATE file_links SET expires_at = ? WHERE token_hash IN (?, ?)')
      .bind(NOW - 1, 'ended-a', 'ended-b')
      .run();

    expect(await repository.deleteExpired(NOW)).toBe(2);

    const rows = await db.prepare('SELECT token_hash FROM file_links').all<{ token_hash: string }>();
    expect(rows.results.map((row) => row.token_hash)).toEqual(['live']);
    expect(await repository.find('live', NOW)).not.toBeNull();
    // Idempotent: a second pass finds nothing left to drop.
    expect(await repository.deleteExpired(NOW)).toBe(0);
  });

  it('drops a row at the boundary, where `find` already refuses it (#212)', async () => {
    const repository = new FileLinksRepository(db);
    const endsAt = await repository.create(link());
    expect(await repository.find('hash-1', endsAt)).toBeNull();

    expect(await repository.deleteExpired(endsAt - 1)).toBe(0);
    expect(await repository.deleteExpired(endsAt)).toBe(1);
    const rows = await db.prepare('SELECT token_hash FROM file_links').all<{ token_hash: string }>();
    expect(rows.results).toHaveLength(0);
  });

  it('sends every value through a placeholder', () => {
    for (const statement of Object.values(FILE_LINK_SQL)) expect(statement).not.toMatch(/\$\{|'\s*\+/);
  });
});
