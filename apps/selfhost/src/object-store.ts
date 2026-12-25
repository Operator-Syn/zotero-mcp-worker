/**
 * The core's `ObjectStore` over a local directory.
 *
 * The decision that carries the safety: an object key never becomes part of a path. A key is hashed, and the file is
 * `objects/<first two hex digits>/<sha-256 of the key>`. Keys come from Zotero filenames the core has only lightly
 * cleaned, so `../`, a leading `/`, a backslash, a NUL or a 120-character name of multi-byte letters are all just text
 * to hash; there is no path to traverse and no name length to overflow. The key itself travels inside the file.
 *
 * One file per object, written whole to `tmp/` and renamed into place, so a reader sees the old object or the new one
 * and never half of either, and the store's own clock stamps `uploaded` in the same file, which is what retention reads.
 *
 *   EISOBJ01 | header length (uint32, big endian) | header (JSON: key, size, uploaded, content type, metadata) | body
 *
 * Symlinks: the layout is fixed, so the places a link could matter are the shard directory and the file. A shard that
 * is not a real directory is refused, and files are opened with `O_NOFOLLOW`, so a planted link is never followed out
 * of the store. The store's directory itself belongs to the operator; an attacker who can already write there is
 * outside this threat model (see docs/storage/01-object-store.md).
 */

import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { lstat, mkdir, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isExpired, type ObjectStore, type StoredObject, type StoredObjectBody } from '@zmcp/mcp-core';

const MAGIC = Buffer.from('EISOBJ01', 'utf8');
const PREAMBLE = MAGIC.length + 4;
const MAX_HEADER_BYTES = 64 * 1024;
/** R2's own limit on a key, so a key the hosted bucket would refuse is refused here too. */
const MAX_KEY_BYTES = 1024;
const LIST_LIMIT = 1000;
/** An abandoned half-written file older than this is a crash leftover. */
const STALE_TMP_MS = 60 * 60 * 1000;
/**
 * The only names this store ever writes, and so the only names it may list or delete. `STORE_DIR` can be shared with, or
 * pre-populated by, something else; a sweep that removed whatever it found would delete files it never created.
 */
const SHARD_NAME = /^[0-9a-f]{2}$/;
const OBJECT_NAME = /^[0-9a-f]{64}$/;
const STAGING_NAME = /^[0-9a-f]{32}\.part$/;

interface Header {
  key: string;
  size: number;
  uploaded: number;
  contentType?: string;
  customMetadata?: Record<string, string>;
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String(error.code));
}

function validKey(key: unknown): key is string {
  return typeof key === 'string' && key !== '' && Buffer.byteLength(key, 'utf8') <= MAX_KEY_BYTES;
}

function parseHeader(raw: unknown): Header | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.key !== 'string' || !validKey(candidate.key)) return null;
  if (typeof candidate.size !== 'number' || !Number.isSafeInteger(candidate.size) || candidate.size < 0) return null;
  if (typeof candidate.uploaded !== 'number' || !Number.isFinite(candidate.uploaded)) return null;
  const header: Header = { key: candidate.key, size: candidate.size, uploaded: candidate.uploaded };
  if (typeof candidate.contentType === 'string') header.contentType = candidate.contentType;
  const meta = candidate.customMetadata;
  if (typeof meta === 'object' && meta !== null) {
    const entries = Object.entries(meta as Record<string, unknown>);
    if (entries.every(([, value]) => typeof value === 'string')) {
      header.customMetadata = Object.fromEntries(entries) as Record<string, string>;
    }
  }
  return header;
}

/** The header and where the body starts, or null for a file that is not one of ours or is cut short. */
async function readHeader(handle: FileHandle, fileSize: number): Promise<{ header: Header; bodyAt: number } | null> {
  if (fileSize < PREAMBLE) return null;
  const preamble = Buffer.alloc(PREAMBLE);
  const { bytesRead } = await handle.read(preamble, 0, PREAMBLE, 0);
  if (bytesRead !== PREAMBLE || !preamble.subarray(0, MAGIC.length).equals(MAGIC)) return null;
  const headerLength = preamble.readUInt32BE(MAGIC.length);
  if (headerLength === 0 || headerLength > MAX_HEADER_BYTES || PREAMBLE + headerLength > fileSize) return null;
  const raw = Buffer.alloc(headerLength);
  const read = await handle.read(raw, 0, headerLength, PREAMBLE);
  if (read.bytesRead !== headerLength) return null;
  let parsed: Header | null;
  try {
    parsed = parseHeader(JSON.parse(raw.toString('utf8')));
  } catch {
    return null;
  }
  if (parsed === null) return null;
  const bodyAt = PREAMBLE + headerLength;
  return fileSize - bodyAt === parsed.size ? { header: parsed, bodyAt } : null;
}

function metadataOf(header: Header): StoredObject {
  return {
    key: header.key,
    size: header.size,
    uploaded: new Date(header.uploaded),
    ...(header.contentType === undefined ? {} : { httpMetadata: { contentType: header.contentType } }),
    ...(header.customMetadata === undefined ? {} : { customMetadata: header.customMetadata }),
  };
}

export interface SweepResult {
  scanned: number;
  removed: number;
}

export class DirectoryObjectStore implements ObjectStore {
  private constructor(private readonly root: string) {}

  /** Creates the directory if needed (mode 0700) and refuses a store root whose `objects` or `tmp` is not a real directory. */
  static async open(dir: string): Promise<DirectoryObjectStore> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const root = await realpath(dir);
    for (const name of ['objects', 'tmp']) {
      const path = join(root, name);
      await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
        if (!isErrno(error, 'EEXIST')) throw error;
      });
      const info = await lstat(path);
      if (!info.isDirectory()) throw new Error(`${path} must be a real directory, not a link or a file`);
    }
    return new DirectoryObjectStore(root);
  }

  /** Where the object for `key` lives. Exposed so a test can plant something there; no caller needs it. */
  locate(key: string): string {
    const hash = createHash('sha256').update(key, 'utf8').digest('hex');
    return join(this.root, 'objects', hash.slice(0, 2), hash);
  }

  /** The shard directory, or null when it is absent (or, with `create`, made). A link in its place is refused. */
  private async shard(path: string, create: boolean): Promise<string | null> {
    const directory = join(path, '..');
    let info = await lstat(directory).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return null;
      throw error;
    });
    if (info === null) {
      if (!create) return null;
      await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
        if (!isErrno(error, 'EEXIST')) throw error;
      });
      info = await lstat(directory);
    }
    if (!info.isDirectory())
      throw new Error('the object store has a link where a directory belongs; refusing to follow it');
    return directory;
  }

  private async openObject(
    key: unknown,
  ): Promise<{ handle: FileHandle; size: number; header: Header; bodyAt: number } | null> {
    if (!validKey(key)) return null;
    const path = this.locate(key);
    let handle: FileHandle | undefined;
    try {
      if ((await this.shard(path, false)) === null) return null;
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile()) throw new Error('not a regular file');
      const found = await readHeader(handle, info.size);
      if (found === null || found.header.key !== key) throw new Error('not this object');
      return { handle, size: info.size, ...found };
    } catch (error) {
      await handle?.close().catch(() => {});
      // Missing, a link (ELOOP), or not ours: all read as "no such object". A link is never followed.
      if (
        isErrno(error, 'ENOENT', 'ELOOP', 'ENOTDIR') ||
        (error instanceof Error && /not (a regular file|this object)/.test(error.message))
      ) {
        return null;
      }
      throw error;
    }
  }

  async head(key: string): Promise<StoredObject | null> {
    const found = await this.openObject(key);
    if (found === null) return null;
    await found.handle.close();
    return metadataOf(found.header);
  }

  async get(key: string): Promise<StoredObjectBody | null> {
    const found = await this.openObject(key);
    if (found === null) return null;
    try {
      const body = Buffer.alloc(found.header.size);
      let offset = 0;
      while (offset < body.length) {
        const { bytesRead } = await found.handle.read(body, offset, body.length - offset, found.bodyAt + offset);
        if (bytesRead === 0) return null; // Deleted and replaced while reading: a miss, not an error.
        offset += bytesRead;
      }
      const copy = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
      return { ...metadataOf(found.header), arrayBuffer: async () => copy };
    } finally {
      await found.handle.close().catch(() => {});
    }
  }

  async put(
    key: string,
    value: Uint8Array,
    options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
  ): Promise<void> {
    if (!validKey(key)) throw new TypeError('object key must be 1 to 1024 bytes');
    const header: Header = { key, size: value.byteLength, uploaded: Date.now() };
    if (options?.httpMetadata?.contentType !== undefined) header.contentType = options.httpMetadata.contentType;
    if (options?.customMetadata !== undefined) header.customMetadata = { ...options.customMetadata };
    const encoded = Buffer.from(JSON.stringify(header), 'utf8');
    if (encoded.length > MAX_HEADER_BYTES) throw new TypeError('object metadata is too large');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(encoded.length);

    const target = this.locate(key);
    await this.shard(target, true);
    const staging = join(this.root, 'tmp', `${randomBytes(16).toString('hex')}.part`);
    let handle: FileHandle | undefined;
    try {
      handle = await open(
        staging,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      await handle.writeFile(MAGIC);
      await handle.writeFile(length);
      await handle.writeFile(encoded);
      await handle.writeFile(value);
      await handle.sync();
      await handle.close();
      handle = undefined;
      // `rename` replaces whatever is at the target, a link included, without following it.
      await rename(staging, target);
    } catch (error) {
      await handle?.close().catch(() => {});
      await unlink(staging).catch(() => {});
      throw error;
    }
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      if (!validKey(key)) continue;
      const path = this.locate(key);
      try {
        // `unlink` removes a link itself and never follows it. Only delete a file that really is this key's object.
        const found = await this.openObject(key);
        if (found === null) continue;
        await found.handle.close();
        await unlink(path);
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) throw error;
      }
    }
  }

  /**
   * Every file the store itself could have written, with its parsed header (null when unreadable): a shard directory
   * `objects/<2 hex>/`, a file named by its 64 hex digit hash that starts with the shard's digits, and, once read, a
   * header whose key hashes to exactly that path. Anything else under `objects/` (a README, a file one digit short, a
   * copy filed under the wrong name, a link or a directory) is not the store's: not listed, not deleted.
   */
  private async *entries(): AsyncGenerator<{ path: string; header: Header | null }> {
    const objects = join(this.root, 'objects');
    for (const shard of await readdir(objects, { withFileTypes: true })) {
      if (!shard.isDirectory() || !SHARD_NAME.test(shard.name)) continue;
      const directory = join(objects, shard.name);
      for (const file of await readdir(directory, { withFileTypes: true })) {
        if (!file.isFile() || !OBJECT_NAME.test(file.name) || !file.name.startsWith(shard.name)) continue;
        const path = join(directory, file.name);
        let handle: FileHandle | undefined;
        try {
          handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
          const info = await handle.stat();
          const header = info.isFile() ? ((await readHeader(handle, info.size))?.header ?? null) : null;
          if (header !== null && this.locate(header.key) !== path) continue;
          yield { path, header };
        } catch (error) {
          if (!isErrno(error, 'ENOENT', 'ELOOP')) throw error;
        } finally {
          await handle?.close().catch(() => {});
        }
      }
    }
  }

  async list(options: {
    prefix?: string;
    cursor?: string;
    limit?: number;
  }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }> {
    const prefix = options.prefix ?? '';
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? LIST_LIMIT) || LIST_LIMIT, 1), LIST_LIMIT);
    let after: Buffer | null = null;
    if (options.cursor !== undefined && options.cursor !== '') {
      after = Buffer.from(options.cursor, 'base64url');
    }

    const keys: string[] = [];
    for await (const { header } of this.entries()) {
      if (header === null || !header.key.startsWith(prefix)) continue;
      if (after !== null && Buffer.compare(Buffer.from(header.key, 'utf8'), after) <= 0) continue;
      keys.push(header.key);
    }
    // R2 lists in UTF-8 binary order; a key-based cursor stays valid while the caller deletes what it was given.
    keys.sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));

    const page = keys.slice(0, limit);
    const truncated = keys.length > limit;
    const last = page[page.length - 1];
    return {
      objects: page.map((key) => ({ key })),
      truncated,
      ...(truncated && last !== undefined ? { cursor: Buffer.from(last, 'utf8').toString('base64url') } : {}),
    };
  }

  /**
   * The backstop for retention: delete every object past `RETENTION_DAYS`, measured from the store's own `uploaded`
   * through the core's `isExpired`, so this file repeats no number. A torn file under a name the store writes is removed
   * too, since the store only ever renames complete files into place. Abandoned staging files (the store's own
   * `<32 hex>.part` names) are removed once they are an hour old. Nothing else in the directory is touched.
   */
  async sweepExpired(now: number = Date.now()): Promise<SweepResult> {
    let scanned = 0;
    let removed = 0;
    for await (const { path, header } of this.entries()) {
      scanned += 1;
      if (header !== null && !isExpired({ uploaded: new Date(header.uploaded) }, now)) continue;
      await unlink(path).catch((error: unknown) => {
        if (!isErrno(error, 'ENOENT')) throw error;
      });
      removed += 1;
    }
    const staging = join(this.root, 'tmp');
    for (const file of await readdir(staging, { withFileTypes: true })) {
      if (!file.isFile() || !STAGING_NAME.test(file.name)) continue;
      const path = join(staging, file.name);
      const info = await stat(path).catch(() => null);
      if (info !== null && now - info.mtimeMs > STALE_TMP_MS) await unlink(path).catch(() => {});
    }
    return { scanned, removed };
  }
}
