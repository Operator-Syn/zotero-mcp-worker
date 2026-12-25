import { describe, expect, it } from 'bun:test';
import { copyFile, mkdir, readdir, readFile, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { deleteTenantCopies, RETENTION_MS, readCopy, tenantNamespace } from '@zmcp/mcp-core';
import { DirectoryObjectStore } from '../src/object-store';
import { startSweeper } from '../src/sweep';
import { withTempDir } from './helpers';

const bytes = (text: string) => new TextEncoder().encode(text);
const text = async (store: DirectoryObjectStore, key: string) => {
  const object = await store.get(key);
  return object === null ? null : new TextDecoder().decode(await object.arrayBuffer());
};

/** Every file under a directory, relative; proves nothing was written outside the store. */
async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) found.push(join(entry.parentPath, entry.name));
  }
  return found;
}

describe('put, head, get, delete', () => {
  it('round-trips bytes and the metadata the core reads back', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      const before = Date.now();
      await store.put('pdfs/group-1/ABCD/paper.pdf', bytes('%PDF-1.7 hello'), {
        httpMetadata: { contentType: 'application/pdf' },
        customMetadata: { library: 'group-1', attachmentKey: 'ABCD' },
      });

      const head = await store.head('pdfs/group-1/ABCD/paper.pdf');
      expect(head?.size).toBe(14);
      expect(head?.httpMetadata?.contentType).toBe('application/pdf');
      expect(head?.customMetadata).toEqual({ library: 'group-1', attachmentKey: 'ABCD' });
      expect(head?.uploaded.getTime()).toBeGreaterThanOrEqual(before);
      expect(await text(store, 'pdfs/group-1/ABCD/paper.pdf')).toBe('%PDF-1.7 hello');
    }));

  it('answers null for a missing key and a key deleted between head and get', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      expect(await store.head('nope')).toBeNull();
      expect(await store.get('nope')).toBeNull();
      await store.put('k', bytes('x'));
      await store.delete('k');
      expect(await store.get('k')).toBeNull();
    }));

  it('deletes one key or many and ignores a missing one', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      await store.put('a', bytes('1'));
      await store.put('b', bytes('2'));
      await store.put('c', bytes('3'));
      await store.delete('a');
      await store.delete(['b', 'never-existed']);
      expect(await store.head('a')).toBeNull();
      expect(await store.head('b')).toBeNull();
      expect(await text(store, 'c')).toBe('3');
    }));

  it('replaces an object and restamps uploaded', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      await store.put('k', bytes('old'));
      const first = (await store.head('k'))?.uploaded.getTime() ?? 0;
      await Bun.sleep(5);
      await store.put('k', bytes('newer'));
      expect(await text(store, 'k')).toBe('newer');
      expect((await store.head('k'))?.uploaded.getTime() ?? 0).toBeGreaterThan(first);
    }));

  it('keeps a long multi-byte filename that no filesystem would accept as a name', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      const key = `pdfs/user-1/KEY/${'論'.repeat(120)}.pdf`;
      await store.put(key, bytes('x'));
      expect(await text(store, key)).toBe('x');
    }));

  it('refuses an empty or over-long key on put, as R2 would', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      await expect(store.put('', bytes('x'))).rejects.toThrow();
      await expect(store.put('k'.repeat(1025), bytes('x'))).rejects.toThrow();
      expect(await store.head('')).toBeNull();
    }));

  it('leaves no staging file behind', async () =>
    withTempDir(async (dir) => {
      const root = join(dir, 'store');
      const store = await DirectoryObjectStore.open(root);
      await store.put('k', bytes('x'));
      expect(await readdir(join(root, 'tmp'))).toEqual([]);
    }));
});

describe('keys cannot leave the store', () => {
  const hostile = [
    '../../escape.pdf',
    '../escape',
    '/etc/passwd',
    'pdfs/../../../escape',
    'a\\..\\..\\escape',
    'null\u0000byte/../../escape',
    '..',
    '.',
    'pdfs/./x/../../../../tmp/escape',
    '%2e%2e/%2e%2e/escape',
  ];

  it.each(hostile)('writes %p inside the store and nowhere else', async (key) =>
    withTempDir(async (dir) => {
      const root = join(dir, 'store');
      const store = await DirectoryObjectStore.open(root);
      await store.put(key, bytes('payload'));

      expect(await text(store, key)).toBe('payload');
      // Everything under the temp directory is the store's: one object, nothing beside it.
      const files = await filesUnder(dir);
      expect(files.length).toBe(1);
      expect(files[0]?.startsWith(join(root, 'objects'))).toBe(true);
      expect((await readdir(dir)).sort()).toEqual(['store']);
    }),
  );

  it('does not follow a symlink planted where an object would be written', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      const outside = join(dir, 'outside.txt');
      await writeFile(outside, 'keep me');
      await store.put('victim', bytes('seed')); // creates the shard directory
      await store.delete('victim');
      await symlink(outside, store.locate('victim'));

      await store.put('victim', bytes('payload'));

      expect(await readFile(outside, 'utf8')).toBe('keep me');
      expect(await text(store, 'victim')).toBe('payload');
    }));

  it('does not read through a symlink, and delete removes the link without touching its target', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      // The link points at a perfectly valid object of ours that lives outside this store, so only refusing to
      // follow it keeps the answer null.
      const other = await DirectoryObjectStore.open(join(dir, 'other'));
      await other.put('k', bytes('top secret'));
      await store.put('k', bytes('seed'));
      await store.delete('k');
      await symlink(other.locate('k'), store.locate('k'));

      expect(await store.head('k')).toBeNull();
      expect(await store.get('k')).toBeNull();
      expect((await store.list({})).objects).toEqual([]);
      await store.delete('k');
      expect(await text(other, 'k')).toBe('top secret');
    }));

  it('refuses a shard directory that is a link out of the store', async () =>
    withTempDir(async (dir) => {
      const root = join(dir, 'store');
      const store = await DirectoryObjectStore.open(root);
      const elsewhere = join(dir, 'elsewhere');
      await mkdir(elsewhere);
      const shard = join(store.locate('k'), '..');
      await symlink(elsewhere, shard);

      await expect(store.put('k', bytes('payload'))).rejects.toThrow(/link/);
      await expect(store.get('k')).rejects.toThrow(/link/);
      expect(await readdir(elsewhere)).toEqual([]);
    }));

  it('refuses a store root whose objects directory is a link', async () =>
    withTempDir(async (dir) => {
      const root = join(dir, 'store');
      await mkdir(root);
      await mkdir(join(dir, 'elsewhere'));
      await symlink(join(dir, 'elsewhere'), join(root, 'objects'));
      await expect(DirectoryObjectStore.open(root)).rejects.toThrow(/real directory/);
    }));

  it('ignores a file that is not an object of ours', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      await store.put('k', bytes('seed'));
      await writeFile(store.locate('k'), 'not an object');
      expect(await store.head('k')).toBeNull();
      expect((await store.list({})).objects).toEqual([]);
    }));
});

describe('list matches what the core relies on from R2', () => {
  it('lists by prefix in key order, in pages with a cursor', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      for (const key of ['b/2', 'a/3', 'a/1', 'a/2', 'ab/1', 'c/1']) await store.put(key, bytes('x'));

      expect((await store.list({ prefix: 'a/' })).objects.map((o) => o.key)).toEqual(['a/1', 'a/2', 'a/3']);
      // A prefix is a string prefix, not a directory: R2 returns `ab/1` for `a`.
      expect((await store.list({ prefix: 'a' })).objects.map((o) => o.key)).toEqual(['a/1', 'a/2', 'a/3', 'ab/1']);

      const first = await store.list({ limit: 2 });
      expect(first.objects.map((o) => o.key)).toEqual(['a/1', 'a/2']);
      expect(first.truncated).toBe(true);
      const second = await store.list({ limit: 2, cursor: first.cursor });
      expect(second.objects.map((o) => o.key)).toEqual(['a/3', 'ab/1']);
      const third = await store.list({ limit: 2, cursor: second.cursor });
      expect(third.objects.map((o) => o.key)).toEqual(['b/2', 'c/1']);
      expect(third.truncated).toBe(false);
      expect(third.cursor).toBeUndefined();
    }));

  it('lets the core delete a tenant namespace across several pages, and no one else', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      const mine = tenantNamespace('t1');
      for (let n = 0; n < 7; n += 1) await store.put(`${mine}/group-1/K${n}/paper.pdf`, bytes('x'));
      await store.put(`${tenantNamespace('t10')}/group-1/K/paper.pdf`, bytes('other tenant'));
      await store.put('pdfs/user-1/K/paper.pdf', bytes('single tenant'));

      // The core pages at 1000; a tiny store cannot reach that, so check the helper end to end instead.
      expect(await deleteTenantCopies({ PDF_BUCKET: store }, mine)).toBe(7);
      expect((await store.list({ prefix: `${mine}/` })).objects).toEqual([]);
      expect((await store.list({})).objects.length).toBe(2);
    }));
});

describe('retention', () => {
  const ageObject = async (store: DirectoryObjectStore, key: string, ageMs: number) => {
    // Rewrite the stored `uploaded` the way an old object would carry it: through the file the store itself wrote.
    const path = store.locate(key);
    const raw = await readFile(path);
    const headerLength = raw.readUInt32BE(8);
    const header = JSON.parse(raw.subarray(12, 12 + headerLength).toString('utf8')) as { uploaded: number };
    header.uploaded = Date.now() - ageMs;
    const encoded = Buffer.from(JSON.stringify(header));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(encoded.length);
    await writeFile(path, Buffer.concat([raw.subarray(0, 8), length, encoded, raw.subarray(12 + headerLength)]));
  };

  it('is the core read path that expires a copy at RETENTION_DAYS, measured from the store clock', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      await store.put('fresh', bytes('x'));
      await store.put('old', bytes('x'));
      await ageObject(store, 'old', RETENTION_MS + 1000);

      expect((await readCopy(store, 'fresh'))?.key).toBe('fresh');
      expect(await readCopy(store, 'old')).toBeNull();
      expect(await store.head('old')).toBeNull(); // readCopy deleted it
    }));

  it('sweeps expired copies nobody reads again, and keeps the rest', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      await store.put('fresh', bytes('x'));
      await store.put('almost', bytes('x'));
      await store.put('boundary', bytes('x'));
      await store.put('expired', bytes('x'));
      await ageObject(store, 'almost', RETENTION_MS - 60_000);
      await ageObject(store, 'boundary', RETENTION_MS); // at the boundary the copy is expired
      await ageObject(store, 'expired', RETENTION_MS * 3);
      // A torn file under a name the store itself writes: the only kind of unreadable file the sweep may remove.
      await mkdir(join(store.locate('torn'), '..'), { recursive: true });
      await writeFile(store.locate('torn'), 'cut short');

      const result = await store.sweepExpired();

      expect(result.removed).toBe(3); // boundary, expired and the unreadable file
      expect((await store.list({})).objects.map((o) => o.key).sort()).toEqual(['almost', 'fresh']);
    }));

  it('leaves alone every file it did not create, in a shared or pre-populated STORE_DIR', async () =>
    withTempDir(async (dir) => {
      const root = join(dir, 'store');
      const store = await DirectoryObjectStore.open(root);
      await store.put('mine', bytes('x'));
      await ageObject(store, 'mine', RETENTION_MS * 2);
      const own = store.locate('mine');
      const ownName = basename(own);
      const ownShard = ownName.slice(0, 2);
      const other = ownShard === 'ab' ? 'cd' : 'ab';

      const foreign = [
        join(root, 'objects', 'README.txt'),
        join(root, 'objects', ownShard, 'notes.txt'),
        join(root, 'objects', ownShard, ownName.slice(0, 63)), // one digit short
        join(root, 'objects', ownShard, `${ownName.slice(0, 63)}G`), // not hexadecimal
        join(root, 'objects', ownShard, ownName.toUpperCase()),
        join(root, 'objects', ownShard, `${ownName}.bak`),
        join(root, 'objects', other, ownName), // a well-formed name in the wrong shard
        join(root, 'objects', 'zz', 'a'.repeat(64)), // not a shard directory
        join(root, 'objects', ownShard, 'sub', ownName), // nested one level too deep
        join(root, 'tmp', 'notes.txt'),
        join(root, 'tmp', `${'a'.repeat(32)}.part.bak`),
        join(root, 'tmp', `${'A'.repeat(32)}.part`),
        join(root, 'tmp', `${'a'.repeat(31)}.part`),
      ];
      const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      for (const path of foreign) {
        await mkdir(join(path, '..'), { recursive: true });
        await writeFile(path, "not the store's");
        await utimes(path, longAgo, longAgo);
      }
      const staging = join(root, 'tmp', `${'a'.repeat(32)}.part`);
      await writeFile(staging, 'abandoned write');
      await utimes(staging, longAgo, longAgo);

      const result = await store.sweepExpired();

      for (const path of foreign) expect(await readFile(path, 'utf8')).toBe("not the store's");
      expect(result.removed).toBe(1); // only the expired object; the staging file is not counted
      expect(
        await stat(own).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      expect(
        await stat(staging).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      expect((await store.list({})).objects).toEqual([]); // and none of it is listed as an object either
    }));

  it('does not list a well-formed object file that sits under a name its key does not hash to', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      await store.put('real', bytes('x'));
      const planted = store.locate('some-other-key');
      await mkdir(join(planted, '..'), { recursive: true });
      await copyFile(store.locate('real'), planted); // a copy of a valid object, filed under the wrong name
      expect((await store.list({})).objects.map((o) => o.key)).toEqual(['real']);
    }));

  it('removes staging files an hour old and leaves a fresh one', async () =>
    withTempDir(async (dir) => {
      const root = join(dir, 'store');
      const store = await DirectoryObjectStore.open(root);
      const stale = join(root, 'tmp', `${'1'.repeat(32)}.part`);
      const live = join(root, 'tmp', `${'2'.repeat(32)}.part`);
      await writeFile(stale, 'x');
      await writeFile(live, 'x');
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await utimes(stale, old, old);

      await store.sweepExpired();

      expect(await stat(live).then(() => true)).toBe(true);
      expect(
        await stat(stale).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
    }));

  it('runs once at start and again on the interval', async () => {
    let sweeps = 0;
    const sweeper = startSweeper(
      {
        sweepExpired: async () => {
          sweeps += 1;
          return { scanned: 0, removed: 0 };
        },
      },
      { intervalMs: 20, log: () => {} },
    );
    await sweeper.first;
    await Bun.sleep(70);
    sweeper.stop();
    expect(sweeps).toBeGreaterThanOrEqual(3);
  });
});
