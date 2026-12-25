/**
 * The key-value store the OAuth provider library keeps its clients, grants and token hashes in.
 *
 * The library was written for Workers KV and asks its host for four things: `get` (text or json), `put` with an expiry
 * and metadata, `delete`, and a prefix `list` with a cursor. This is that surface over a directory, so nothing outside
 * the container is needed and nothing is lost on a restart. It stores no Zotero key and no donor or account data: only
 * what the library writes, which is hashes of tokens, encrypted grants and registered clients.
 *
 * How it keeps the promises the endpoints behind it need:
 * - **One file per key, named by the SHA-256 of the key.** A key is client input in the end (a client ID, a token ID),
 *   so it never becomes part of a path. The key is stored inside the file and checked against the name on load.
 * - **Whole files only.** A write goes to a temporary file, is flushed, then renamed over the old one, so a crash
 *   leaves the old value or the new one and never half of either; a leftover temporary file is deleted on the next
 *   start. Writes are synchronous, so two writes to one key land in the order they were made.
 * - **Private.** The directory is mode 0700 and each file 0600.
 * - **Bounded.** The registration, authorization and token endpoints answer callers who have no credential yet, and
 *   each of those writes here. A key, a value and the number of entries are capped; a new key past the cap is an
 *   error (the library answers `server_error`), and a replace or a delete always works. Expired entries do not count.
 * - **Expiry is the store's.** An entry past its expiry reads as absent, is removed when met and by `sweepExpired`,
 *   and is dropped at start.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

export interface StoreLimits {
  /** Live entries. A personal server holds a few dozen: clients, grants, tokens and the pending sign-ins. */
  maxEntries: number;
  maxKeyBytes: number;
  maxValueBytes: number;
}

export const DEFAULT_STORE_LIMITS: StoreLimits = { maxEntries: 5000, maxKeyBytes: 512, maxValueBytes: 64 * 1024 };

/** The longest expiry accepted. A refresh token lasts days or months; ten years is a mistake, not a setting. */
const MAX_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;
const LIST_LIMIT = 1000;

export class OAuthStoreFullError extends Error {
  constructor() {
    super('the OAuth store is full');
    this.name = 'OAuthStoreFullError';
  }
}

export interface OAuthStoreOptions {
  limits?: Partial<StoreLimits>;
  /** Milliseconds since the epoch. Read at each call, so a test (or `setSystemTime`) can move it. */
  now?: () => number;
}

interface Entry {
  value: string;
  /** Seconds since the epoch, as Workers KV reports it. */
  expiration?: number;
  metadata?: unknown;
}

interface OnDisk extends Entry {
  key: string;
}

type ReadType = 'text' | 'json' | { type?: string } | undefined;

export interface KvListKey {
  name: string;
  expiration?: number;
  metadata?: unknown;
}

export interface KvListResult {
  keys: KvListKey[];
  list_complete: boolean;
  cursor?: string;
}

const hashOf = (key: string): string => createHash('sha256').update(key, 'utf8').digest('hex');

function readType(type: ReadType): 'text' | 'json' {
  const wanted = typeof type === 'object' && type !== null ? type.type : type;
  if (wanted === undefined || wanted === 'text') return 'text';
  if (wanted === 'json') return 'json';
  throw new TypeError(`the OAuth store reads text and json, not "${String(wanted)}"`);
}

function isOnDisk(value: unknown): value is OnDisk {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.key !== 'string' || typeof record.value !== 'string') return false;
  return (
    record.expiration === undefined || (typeof record.expiration === 'number' && Number.isFinite(record.expiration))
  );
}

export class OAuthStore {
  private readonly entries = new Map<string, Entry>();
  private readonly limits: StoreLimits;
  private readonly clock: () => number;
  /** Files at start that were not a readable entry of this store: reported, never deleted. */
  skipped = 0;

  private constructor(
    private readonly dir: string,
    options: OAuthStoreOptions,
  ) {
    this.limits = { ...DEFAULT_STORE_LIMITS, ...options.limits };
    this.clock = options.now ?? (() => Date.now());
  }

  /** Creates the directory if needed and loads what is in it. Throws when it cannot be created or read. */
  static open(dir: string, options: OAuthStoreOptions = {}): OAuthStore {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // A directory the user does not own (a mounted volume) keeps the mode it has.
    }
    const store = new OAuthStore(dir, options);
    store.load();
    return store;
  }

  /** The entries that have not expired. */
  get size(): number {
    let live = 0;
    for (const entry of this.entries.values()) if (this.isLive(entry)) live += 1;
    return live;
  }

  async get(key: string, type?: ReadType): Promise<unknown> {
    const kind = readType(type);
    const entry = this.live(key);
    if (entry === null) return null;
    return kind === 'json' ? JSON.parse(entry.value) : entry.value;
  }

  async getWithMetadata(key: string, type?: ReadType): Promise<{ value: unknown; metadata: unknown }> {
    const kind = readType(type);
    const entry = this.live(key);
    if (entry === null) return { value: null, metadata: null };
    return { value: kind === 'json' ? JSON.parse(entry.value) : entry.value, metadata: entry.metadata ?? null };
  }

  async put(
    key: string,
    value: string,
    options: { expirationTtl?: number; expiration?: number; metadata?: unknown } = {},
  ): Promise<void> {
    if (typeof value !== 'string') throw new TypeError('the OAuth store keeps strings');
    const keyBytes = Buffer.byteLength(key, 'utf8');
    if (keyBytes === 0 || keyBytes > this.limits.maxKeyBytes) {
      throw new RangeError(`a key must be 1 to ${this.limits.maxKeyBytes} bytes`);
    }
    if (Buffer.byteLength(value, 'utf8') > this.limits.maxValueBytes) {
      throw new RangeError(`a value must be at most ${this.limits.maxValueBytes} bytes`);
    }
    const expiration = this.expirationFor(options);

    if (this.live(key) === null && this.size >= this.limits.maxEntries) {
      this.sweepExpired();
      if (this.size >= this.limits.maxEntries) throw new OAuthStoreFullError();
    }

    const entry: Entry = { value };
    if (expiration !== undefined) entry.expiration = expiration;
    if (options.metadata !== undefined) entry.metadata = options.metadata;
    this.write(key, { key, ...entry });
    this.entries.set(key, entry);
  }

  async delete(key: string): Promise<void> {
    this.remove(key);
  }

  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}): Promise<KvListResult> {
    const prefix = options.prefix ?? '';
    const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? LIST_LIMIT)), LIST_LIMIT);
    const after = options.cursor;
    const names = [...this.entries.keys()]
      .filter((name) => name.startsWith(prefix) && this.live(name) !== null && (after === undefined || name > after))
      .sort();
    const page = names.slice(0, limit);
    const keys = page.map((name): KvListKey => {
      const entry = this.entries.get(name) as Entry;
      const listed: KvListKey = { name };
      if (entry.expiration !== undefined) listed.expiration = entry.expiration;
      if (entry.metadata !== undefined) listed.metadata = entry.metadata;
      return listed;
    });
    const complete = names.length <= limit;
    return complete ? { keys, list_complete: true } : { keys, list_complete: false, cursor: page.at(-1) };
  }

  /** Removes every expired entry and its file; returns how many. */
  sweepExpired(): number {
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (this.isLive(entry)) continue;
      this.remove(key);
      removed += 1;
    }
    return removed;
  }

  private isLive(entry: Entry): boolean {
    return entry.expiration === undefined || entry.expiration * 1000 > this.clock();
  }

  private live(key: string): Entry | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (this.isLive(entry)) return entry;
    this.remove(key);
    return null;
  }

  private expirationFor(options: { expirationTtl?: number; expiration?: number }): number | undefined {
    const { expirationTtl, expiration } = options;
    if (expirationTtl !== undefined) {
      if (!Number.isFinite(expirationTtl) || expirationTtl <= 0 || expirationTtl > MAX_TTL_SECONDS) {
        throw new RangeError(`expirationTtl must be between 1 and ${MAX_TTL_SECONDS} seconds`);
      }
      return Math.floor(this.clock() / 1000 + expirationTtl);
    }
    if (expiration !== undefined) {
      if (!Number.isFinite(expiration) || expiration <= 0 || expiration > this.clock() / 1000 + MAX_TTL_SECONDS) {
        throw new RangeError(`expiration must be a time in seconds less than ${MAX_TTL_SECONDS} seconds ahead`);
      }
      return Math.floor(expiration);
    }
    return undefined;
  }

  private path(key: string): string {
    return join(this.dir, `${hashOf(key)}.json`);
  }

  private write(key: string, record: OnDisk): void {
    const path = this.path(key);
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify(record));
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      this.discard(temporary);
      throw error;
    }
    closeSync(fd);
    try {
      renameSync(temporary, path);
    } catch (error) {
      this.discard(temporary);
      throw error;
    }
  }

  private remove(key: string): void {
    this.entries.delete(key);
    this.discard(this.path(key));
  }

  private discard(path: string): void {
    try {
      unlinkSync(path);
    } catch {
      // Already gone, or not ours to remove: either way there is nothing to keep.
    }
  }

  private load(): void {
    for (const name of readdirSync(this.dir)) {
      if (name.endsWith('.tmp')) {
        this.discard(join(this.dir, name));
        continue;
      }
      if (!name.endsWith('.json')) continue;
      const record = this.read(name);
      if (record === null) {
        this.skipped += 1;
        continue;
      }
      const { key, ...entry } = record;
      if (this.isLive(entry)) this.entries.set(key, entry);
      else this.discard(join(this.dir, name));
    }
  }

  private read(name: string): OnDisk | null {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(this.dir, name), 'utf8'));
      if (!isOnDisk(parsed) || `${hashOf(parsed.key)}.json` !== name) return null;
      return parsed;
    } catch {
      return null;
    }
  }
}
