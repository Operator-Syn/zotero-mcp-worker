import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_STORE_LIMITS, OAuthStore, OAuthStoreFullError } from '../src/oauth/store';
import { withTempDir } from './helpers';

/**
 * The key-value store the OAuth provider library keeps its clients, grants and token hashes in. It has to behave like
 * the Workers KV the library was written against (TTLs, metadata, prefix listing), survive a restart, and stay bounded,
 * because the endpoints that write to it are reachable without a credential.
 */

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe('the KV surface the provider library uses', () => {
  it('stores text and json, and answers null for a key it does not have', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      await store.put('client:a', JSON.stringify({ name: 'one' }));
      await store.put('plain', 'hello');
      expect(await store.get('client:a', { type: 'json' })).toEqual({ name: 'one' });
      expect(await store.get('client:a', 'json')).toEqual({ name: 'one' });
      expect(await store.get('client:a')).toBe('{"name":"one"}');
      expect(await store.get('plain', 'text')).toBe('hello');
      expect(await store.get('missing')).toBeNull();
      expect(await store.get('missing', { type: 'json' })).toBeNull();
    }));

  it('replaces a value, and forgets one that is deleted, including one that was never there', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      await store.put('k', 'one');
      await store.put('k', 'two');
      expect(await store.get('k')).toBe('two');
      await store.delete('k');
      expect(await store.get('k')).toBeNull();
      await store.delete('k');
      await store.delete('never-existed');
      expect(store.size).toBe(0);
    }));

  it('hands back the metadata it was given, with the value', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      await store.put('k', '{"a":1}', { metadata: { owner: 'x' } });
      expect(await store.getWithMetadata('k', { type: 'json' })).toEqual({ value: { a: 1 }, metadata: { owner: 'x' } });
      expect(await store.getWithMetadata('absent')).toEqual({ value: null, metadata: null });
    }));

  it('throws on a json read of a value that is not json, as KV does', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      await store.put('k', 'not json');
      await expect(store.get('k', { type: 'json' })).rejects.toThrow();
    }));

  it('lists by prefix in key order, and pages with a cursor until the list is complete', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      for (const key of ['grant:b', 'client:3', 'client:1', 'token:z', 'client:2']) await store.put(key, '1');
      const all = await store.list({ prefix: 'client:' });
      expect(all.keys.map((key) => key.name)).toEqual(['client:1', 'client:2', 'client:3']);
      expect(all.list_complete).toBe(true);

      const first = await store.list({ prefix: 'client:', limit: 2 });
      expect(first.keys.map((key) => key.name)).toEqual(['client:1', 'client:2']);
      expect(first.list_complete).toBe(false);
      const second = await store.list({ prefix: 'client:', limit: 2, cursor: first.cursor });
      expect(second.keys.map((key) => key.name)).toEqual(['client:3']);
      expect(second.list_complete).toBe(true);
      expect((await store.list()).keys.length).toBe(5);
      expect((await store.list({ prefix: 'nothing:' })).keys).toEqual([]);
    }));

  it('carries metadata and expiry on the listing, since the library reads them from there', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir, { now: () => 1_000_000 });
      await store.put('k', '1', { metadata: { m: 1 }, expirationTtl: 100 });
      const [entry] = (await store.list()).keys;
      expect(entry).toEqual({ name: 'k', metadata: { m: 1 }, expiration: 1100 });
    }));
});

describe('expiry', () => {
  it('forgets a value once its ttl has passed, not before, and counts the ttl from the write', async () =>
    withTempDir(async (dir) => {
      let now = 1_000_000;
      const store = OAuthStore.open(dir, { now: () => now });
      await store.put('k', 'v', { expirationTtl: 60 });
      now += 59_999;
      expect(await store.get('k')).toBe('v');
      now += 2;
      expect(await store.get('k')).toBeNull();
      expect((await store.list()).keys).toEqual([]);
      expect(store.size).toBe(0);
    }));

  it('takes an absolute expiry in seconds as well', async () =>
    withTempDir(async (dir) => {
      let now = 5_000_000;
      const store = OAuthStore.open(dir, { now: () => now });
      await store.put('k', 'v', { expiration: 5_100 });
      expect(await store.get('k')).toBe('v');
      now = 5_100_000;
      expect(await store.get('k')).toBeNull();
    }));

  it('keeps a value with no expiry for good', async () =>
    withTempDir(async (dir) => {
      let now = 1;
      const store = OAuthStore.open(dir, { now: () => now });
      await store.put('k', 'v');
      now = 10 ** 14;
      expect(await store.get('k')).toBe('v');
    }));

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, 1.5e300])('refuses the ttl %p', async (ttl) =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      await expect(store.put('k', 'v', { expirationTtl: ttl })).rejects.toThrow(/expir/i);
      expect(store.size).toBe(0);
    }),
  );

  it('removes the expired values and their files when it sweeps, and says how many', async () =>
    withTempDir(async (dir) => {
      let now = 1_000_000;
      const store = OAuthStore.open(dir, { now: () => now });
      await store.put('short', 'v', { expirationTtl: 60 });
      await store.put('long', 'v', { expirationTtl: 6000 });
      await store.put('forever', 'v');
      now += 120_000;
      expect(store.sweepExpired()).toBe(1);
      expect(store.sweepExpired()).toBe(0);
      expect((await readdir(dir)).length).toBe(2);
      expect(store.size).toBe(2);
    }));
});

describe('keeping it across a restart', () => {
  it('reads back what an earlier run wrote, with its metadata and expiry', async () =>
    withTempDir(async (dir) => {
      const first = OAuthStore.open(dir, { now: () => 1_000_000 });
      await first.put('client:a', '{"id":"a"}', { metadata: { m: 1 } });
      await first.put('grant:g', '{"id":"g"}', { expirationTtl: 3600 });
      const second = OAuthStore.open(dir, { now: () => 2_000_000 });
      expect(await second.get('client:a', 'json')).toEqual({ id: 'a' });
      expect((await second.getWithMetadata('client:a')).metadata).toEqual({ m: 1 });
      expect(await second.get('grant:g', 'json')).toEqual({ id: 'g' });
      expect(second.size).toBe(2);
    }));

  it('drops what expired while it was down, and deletes the file', async () =>
    withTempDir(async (dir) => {
      const first = OAuthStore.open(dir, { now: () => 1_000_000 });
      await first.put('old', 'v', { expirationTtl: 60 });
      await first.put('new', 'v', { expirationTtl: 3600 });
      const second = OAuthStore.open(dir, { now: () => 1_000_000 + 600_000 });
      expect(await second.get('old')).toBeNull();
      expect(await second.get('new')).toBe('v');
      expect((await readdir(dir)).length).toBe(1);
    }));

  it('sees a delete from an earlier run as a delete', async () =>
    withTempDir(async (dir) => {
      const first = OAuthStore.open(dir);
      await first.put('k', 'v');
      await first.delete('k');
      expect(await OAuthStore.open(dir).get('k')).toBeNull();
    }));

  it('skips a file it cannot read as an entry, and one whose name is not the hash of its key, without failing to open', async () =>
    withTempDir(async (dir) => {
      const first = OAuthStore.open(dir);
      await first.put('good', 'v');
      await writeFile(join(dir, `${sha256('broken')}.json`), '{ not json');
      await writeFile(join(dir, `${sha256('other')}.json`), JSON.stringify({ key: 'mismatched', value: 'x' }));
      await writeFile(join(dir, `${sha256('shape')}.json`), JSON.stringify({ key: 'shape', value: 42 }));
      await writeFile(join(dir, 'stray.txt'), 'unrelated');
      const second = OAuthStore.open(dir);
      expect(await second.get('good')).toBe('v');
      expect(second.size).toBe(1);
      expect(second.skipped).toBe(3);
    }));

  it('clears a half-written temporary file left by a crash', async () =>
    withTempDir(async (dir) => {
      await writeFile(join(dir, `${sha256('k')}.json.abc123.tmp`), '{"partial"');
      OAuthStore.open(dir);
      expect(await readdir(dir)).toEqual([]);
    }));
});

describe('what reaches the disk', () => {
  it('names each file by the hash of its key, so no key ever becomes part of a path', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      const hostile = ['../../etc/passwd', '..', '.', '/abs/path', 'a/b/c', 'client:..\\..\\x', 'nul\u0000byte', 'ü'];
      for (const key of hostile) await store.put(key, 'v');
      const names = await readdir(dir);
      expect(names.sort()).toEqual(hostile.map((key) => `${sha256(key)}.json`).sort());
      for (const key of hostile) expect(await store.get(key)).toBe('v');
    }));

  it('writes files only the server user can read, in a directory only that user can enter', async () =>
    withTempDir(async (dir) => {
      const nested = join(dir, 'state', 'oauth');
      const store = OAuthStore.open(nested);
      await store.put('k', 'v');
      expect((await stat(nested)).mode & 0o777).toBe(0o700);
      const [name] = await readdir(nested);
      expect((await stat(join(nested, name ?? ''))).mode & 0o777).toBe(0o600);
    }));

  it('leaves no temporary file behind and writes whole files, so a reader never sees half of one', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      await Promise.all(Array.from({ length: 20 }, (_value, index) => store.put('same', `value-${index}`)));
      const names = await readdir(dir);
      expect(names.length).toBe(1);
      expect(names[0]).toBe(`${sha256('same')}.json`);
      const onDisk = JSON.parse(await readFile(join(dir, names[0] ?? ''), 'utf8'));
      expect(onDisk.key).toBe('same');
      expect(await store.get('same')).toBe(onDisk.value);
    }));

  it('stores the value as given, so a token hash or an encrypted grant is never re-encoded', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      const value = JSON.stringify({ hash: 'abc', nested: { ü: ['a"b', '\n'] } });
      await store.put('k', value);
      expect(await OAuthStore.open(dir).get('k')).toBe(value);
    }));
});

describe('staying bounded', () => {
  it('refuses a key that is empty or longer than the limit, and a value over its limit', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir, { limits: { maxKeyBytes: 16, maxValueBytes: 32 } });
      await expect(store.put('', 'v')).rejects.toThrow(/key/i);
      await expect(store.put('k'.repeat(17), 'v')).rejects.toThrow(/key/i);
      await expect(store.put('ü'.repeat(9), 'v')).rejects.toThrow(/key/i); // 18 bytes
      await expect(store.put('k', 'v'.repeat(33))).rejects.toThrow(/value/i);
      await store.put('k'.repeat(16), 'v'.repeat(32));
      expect(store.size).toBe(1);
    }));

  it('refuses a value that is not a string, which KV would accept as a stream but the library never sends', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      for (const value of [42, null, undefined, {}, new Uint8Array(2)]) {
        await expect(store.put('k', value as never)).rejects.toThrow(TypeError);
      }
    }));

  it('stops taking new keys at the entry limit, but still replaces and deletes', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir, { limits: { maxEntries: 3 } });
      for (const key of ['a', 'b', 'c']) await store.put(key, '1');
      await expect(store.put('d', '1')).rejects.toBeInstanceOf(OAuthStoreFullError);
      expect(await store.get('d')).toBeNull();
      await store.put('b', '2');
      expect(await store.get('b')).toBe('2');
      await store.delete('a');
      await store.put('d', '1');
      expect(store.size).toBe(3);
    }));

  it('counts only live entries against the limit, so expiry frees room', async () =>
    withTempDir(async (dir) => {
      let now = 1_000_000;
      const store = OAuthStore.open(dir, { now: () => now, limits: { maxEntries: 2 } });
      await store.put('a', '1', { expirationTtl: 60 });
      await store.put('b', '1', { expirationTtl: 60 });
      now += 120_000;
      await store.put('c', '1');
      await store.put('d', '1');
      expect(store.size).toBe(2);
    }));

  it('opens a directory that already holds more than the limit, and loses none of it', async () =>
    withTempDir(async (dir) => {
      const big = OAuthStore.open(dir);
      for (const key of ['a', 'b', 'c', 'd']) await big.put(key, '1');
      const small = OAuthStore.open(dir, { limits: { maxEntries: 2 } });
      expect(small.size).toBe(4);
      await expect(small.put('e', '1')).rejects.toBeInstanceOf(OAuthStoreFullError);
    }));

  it('ships limits sized for one person: far more than needed, far less than a disk', () => {
    expect(DEFAULT_STORE_LIMITS.maxEntries).toBeGreaterThanOrEqual(1000);
    expect(DEFAULT_STORE_LIMITS.maxEntries).toBeLessThanOrEqual(20_000);
    expect(DEFAULT_STORE_LIMITS.maxValueBytes).toBeLessThanOrEqual(256 * 1024);
    expect(DEFAULT_STORE_LIMITS.maxKeyBytes).toBeLessThanOrEqual(1024);
  });
});

describe('a write that fails', () => {
  it('is an error the caller sees and leaves the old value in place, so nothing is half-saved', async () =>
    withTempDir(async (dir) => {
      const store = OAuthStore.open(dir);
      await store.put('k', 'old');
      // A directory where the file belongs makes the rename fail.
      const target = join(dir, `${sha256('blocked')}.json`);
      await Bun.write(join(target, 'inside'), 'x');
      await expect(store.put('blocked', 'v')).rejects.toThrow();
      expect(await store.get('blocked')).toBeNull();
      expect(await store.get('k')).toBe('old');
      expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    }));
});
