/**
 * Zotero Web API client.
 *
 * Reads are GET-only. Writes go through the versioned client at the bottom of
 * this file, which always sends If-Unmodified-Since-Version. There is no other
 * write path: tools must call these functions, never fetch directly.
 *
 * Docs: https://www.zotero.org/support/dev/web_api/v3/basics
 */

const API_ORIGIN = 'https://api.zotero.org';
const API_VERSION = '3';

export class ZoteroError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(`Zotero API ${status}: ${detail}`);
    this.name = 'ZoteroError';
    this.status = status;
    this.detail = detail;
  }
}

export interface ZoteroResponse<T> {
  data: T;
  total: number | null;
}

/** `/groups/<id>` or `/users/<id>`, validated so a typo fails loudly. */
export function libraryPrefix(env: Env): string {
  const type = (env.ZOTERO_LIBRARY_TYPE ?? '').trim().toLowerCase();
  const id = (env.ZOTERO_LIBRARY_ID ?? '').trim();

  if (type !== 'group' && type !== 'user') {
    throw new Error(`ZOTERO_LIBRARY_TYPE must be "group" or "user" (got "${env.ZOTERO_LIBRARY_TYPE ?? ''}")`);
  }
  if (!/^\d+$/.test(id)) {
    throw new Error(`ZOTERO_LIBRARY_ID must be a numeric id (got "${env.ZOTERO_LIBRARY_ID ?? ''}")`);
  }
  return `/${type}s/${id}`;
}

/**
 * GET a Zotero resource, returning the parsed body plus the Total-Results
 * header (null when the endpoint does not report one).
 */
export async function zget<T>(
  env: Env,
  path: string,
  params: Record<string, string | number | undefined> = {},
  signal?: AbortSignal,
): Promise<ZoteroResponse<T>> {
  if (!env.ZOTERO_API_KEY) {
    throw new Error('ZOTERO_API_KEY is not configured on this Worker');
  }

  const url = new URL(API_ORIGIN + libraryPrefix(env) + path);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(name, String(value));
  }

  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: {
      'Zotero-API-Version': API_VERSION,
      'Zotero-API-Key': env.ZOTERO_API_KEY,
      Accept: 'application/json',
    },
    signal: signal ?? null,
  });

  const totalHeader = response.headers.get('Total-Results');
  const total = totalHeader === null ? null : Number(totalHeader);

  if (!response.ok) {
    const body = await response.text();
    throw new ZoteroError(response.status, body.slice(0, 400));
  }

  const data = (await response.json()) as T;
  return { data, total: Number.isFinite(total) ? total : null };
}

/** Zotero API hides the user's own id behind `0` on the *local* API only; the Web API needs the real one. */
export async function resolveUserId(env: Env, signal?: AbortSignal): Promise<number> {
  const response = await fetch(`${API_ORIGIN}/keys/current`, {
    headers: { 'Zotero-API-Version': API_VERSION, 'Zotero-API-Key': env.ZOTERO_API_KEY },
    signal: signal ?? null,
  });
  if (!response.ok) throw new ZoteroError(response.status, (await response.text()).slice(0, 400));
  const key = (await response.json()) as { userID?: number };
  if (typeof key.userID !== 'number') throw new Error('Zotero did not report a userID for this key');
  return key.userID;
}

// ---------------------------------------------------------------------------
// Write client. Everything below issues POST/PATCH/DELETE; the read path above
// is unchanged. Zotero requires If-Unmodified-Since-Version on every write that
// modifies an existing object (428 otherwise), so the version is always sent.
// ---------------------------------------------------------------------------

export type WriteMethod = 'POST' | 'PATCH' | 'DELETE';

const MAX_ATTEMPTS = 3;
const MAX_WAIT_MS = 10_000;
const MAX_JITTER_MS = 250;
/** Zotero accepts at most 50 objects per multi-object request. */
const CHUNK_SIZE = 50;
/** Workers cap subrequests per invocation; refuse fan-out beyond this. */
/**
 * Per-call ceiling. Each object can cost several subrequests (a version read
 * plus up to three attempts), so this is a subrequest bound, not a Zotero one:
 * worst case here is ~600, inside a Paid Worker's 10,000. A Free Worker allows
 * 50 subrequests per request and cannot serve multi-object writes at all.
 */
export const MAX_OBJECTS_PER_OPERATION = 100;
const DEFAULT_CONCURRENCY = 6;

export interface WriteResponse {
  status: number;
  json: unknown;
}

export interface WriteOutcome {
  succeeded: string[];
  failed: { key: string; status: number | string; message: string }[];
}

export interface CreateOutcome {
  created: { index: number; key: string }[];
  failed: { index: number; message: string }[];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function jitter(signal?: AbortSignal): Promise<void> {
  return sleep(Math.floor(Math.random() * (MAX_JITTER_MS + 1)), signal);
}

/**
 * Wait in ms from either a delta-seconds header or an HTTP-date, bounded by
 * MAX_WAIT_MS; null when absent or unparsable. Zotero sends seconds today, but
 * RFC 9110 permits a date, and `Number("Wed, 21 Oct ...")` is NaN, so a
 * date-form Retry-After would otherwise be silently ignored.
 */
function headerWaitMs(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_WAIT_MS);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(0, at - Date.now()), MAX_WAIT_MS);
}

/**
 * The write may or may not have been applied: a network failure while reading
 * the response, or a 2xx whose body cannot be parsed. This must NOT be reported
 * as a definite failure — Zotero has no idempotency keys and POST is not
 * idempotent, so telling a caller "not created" when the objects exist invites a
 * retry that duplicates them permanently.
 */
export class UncertainOutcome extends Error {
  constructor(
    readonly status: number | string,
    readonly detail: string,
  ) {
    super(`outcome unknown (${status}): ${detail}`);
    this.name = 'UncertainOutcome';
  }
}

/**
 * One authenticated write. `path` is relative to the library prefix. Retries
 * (3 attempts total): 429/503 honour Retry-After (capped at 10s). A 412 is
 * retried only when we fetched the version ourselves — an explicit caller
 * version is a concurrency guard, so a 412 there surfaces as a conflict instead
 * of silently overwriting whoever got there first. POST is never retried on 412.
 * A `Backoff` header delays the return so the next request waits.
 */
export async function zsend(
  env: Env,
  method: WriteMethod,
  path: string,
  body: unknown,
  version?: number,
  signal?: AbortSignal,
  options?: { authoritativeVersion?: boolean },
): Promise<WriteResponse> {
  if (!env.ZOTERO_API_KEY) {
    throw new Error('ZOTERO_API_KEY is not configured on this Worker');
  }

  const url = API_ORIGIN + libraryPrefix(env) + path;
  let currentVersion = version;
  /**
   * A version the *caller* pinned is a precondition: a 412 then means someone
   * else edited the object, and overwriting them silently is the bug optimistic
   * concurrency exists to prevent. A version this client fetched for itself is
   * just a starting point, so a 412 there is retried with the fresh version.
   */
  const versionIsAuthoritative = options?.authoritativeVersion === true;

  for (let attempt = 1; ; attempt++) {
    const headers: Record<string, string> = {
      'Zotero-API-Version': API_VERSION,
      'Zotero-API-Key': env.ZOTERO_API_KEY,
      Accept: 'application/json',
    };
    if (currentVersion !== undefined) headers['If-Unmodified-Since-Version'] = String(currentVersion);
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
      signal: signal ?? null,
    });

    if (response.ok) {
      const text = await response.text();
      const backoff = headerWaitMs(response.headers.get('Backoff'));
      if (backoff !== null && backoff > 0) await sleep(backoff, signal);
      let json: unknown = null;
      if (text) {
        try {
          json = JSON.parse(text) as unknown;
        } catch {
          // 2xx means the write landed; an unreadable body is an unknown
          // outcome, not a failed write, so it must not look retryable.
          throw new UncertainOutcome(response.status, text.slice(0, 200));
        }
      }
      return { status: response.status, json };
    }

    const detail = (await response.text()).slice(0, 400);
    const failure = new ZoteroError(response.status, detail);
    if (attempt >= MAX_ATTEMPTS) throw failure;

    if (response.status === 429 || response.status === 503) {
      const wait =
        headerWaitMs(response.headers.get('Retry-After')) ?? headerWaitMs(response.headers.get('Backoff')) ?? 1000;
      await sleep(wait, signal);
      await jitter(signal);
      continue;
    }

    // A POST has no existing object to re-read; a caller-supplied version is a
    // guard the caller wants enforced, so a conflict is reported, not papered over.
    if (response.status === 412 && method !== 'POST' && currentVersion !== undefined && !versionIsAuthoritative) {
      currentVersion = await readVersion(env, path, signal);
      await jitter(signal);
      continue;
    }

    throw failure;
  }
}

/** Current `version` of an object, trashed or not. */
async function readVersion(env: Env, path: string, signal?: AbortSignal): Promise<number> {
  const { data } = await zget<{ version?: number }>(env, path, { includeTrashed: 1 }, signal);
  if (typeof data.version !== 'number') throw new Error(`Zotero did not report a version for ${path}`);
  return data.version;
}

/** Bounded-concurrency map: never more than `limit` in flight, results in input order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));

  async function worker(): Promise<void> {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T, index);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

/** `ZOTERO_MAX_CONCURRENCY` clamped to 1..10; default 6 on missing or garbage. */
export function resolveWriteConcurrency(env: Env): number {
  const parsed = Number.parseInt(String(env.ZOTERO_MAX_CONCURRENCY ?? '').trim(), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_CONCURRENCY;
  return Math.min(10, Math.max(1, parsed));
}

/** Writes are on unless the deployment explicitly turns them off. */
export function writesEnabled(env: Env): boolean {
  return (
    String(env.ZOTERO_WRITE_ENABLED ?? 'true')
      .trim()
      .toLowerCase() !== 'false'
  );
}

function assertCap(count: number, what: string): void {
  if (count > MAX_OBJECTS_PER_OPERATION) {
    throw new Error(
      `Too many ${what}: ${count} requested, the cap is ${MAX_OBJECTS_PER_OPERATION} per operation. ` +
        'This bound exists because each object can cost several subrequests (a version read plus up to three ' +
        'attempts), and a Worker has a per-request subrequest budget.',
    );
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function failureOf(key: string, error: unknown): WriteOutcome['failed'][number] {
  if (error instanceof ZoteroError) return { key, status: error.status, message: error.detail };
  if (error instanceof UncertainOutcome) {
    return {
      key,
      status: 'unknown',
      message: `${error.detail} — the write may have succeeded; read the object before retrying`,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    key,
    status: 'unknown',
    message: `${message} — the write may have succeeded; read the object before retrying`,
  };
}

interface MultiWriteResult {
  success?: Record<string, string>;
  failed?: Record<string, { message?: string }>;
}

async function createObjects(env: Env, path: string, drafts: unknown[], signal?: AbortSignal): Promise<CreateOutcome> {
  const chunks = chunk(drafts, CHUNK_SIZE);
  const outcomes = await mapLimit(chunks, resolveWriteConcurrency(env), async (objects, c): Promise<CreateOutcome> => {
    const offset = c * CHUNK_SIZE;
    try {
      const { json } = await zsend(env, 'POST', path, objects, undefined, signal);
      const result = (json ?? {}) as MultiWriteResult;
      const created = Object.entries(result.success ?? {}).map(([i, key]) => ({ index: offset + Number(i), key }));
      const failed = Object.entries(result.failed ?? {}).map(([i, f]) => ({
        index: offset + Number(i),
        message: f.message ?? 'unknown failure',
      }));
      return { created, failed };
    } catch (error) {
      // Only a Zotero verdict is a definite failure. Anything else (network
      // reset while reading the response, unparsable 2xx, abort) leaves the
      // outcome unknown, and calling that "failed" invites a retry that would
      // duplicate every object the server actually created.
      const message =
        error instanceof ZoteroError
          ? error.detail
          : `outcome unknown — the write may have succeeded; verify before retrying (${error instanceof Error ? error.message : String(error)})`;
      return { created: [], failed: objects.map((_, i) => ({ index: offset + i, message })) };
    }
  });
  return {
    created: outcomes.flatMap((o) => o.created).sort((a, b) => a.index - b.index),
    failed: outcomes.flatMap((o) => o.failed).sort((a, b) => a.index - b.index),
  };
}

export async function createItems(
  env: Env,
  drafts: Record<string, unknown>[],
  signal?: AbortSignal,
): Promise<CreateOutcome> {
  assertCap(drafts.length, 'items');
  return createObjects(env, '/items', drafts, signal);
}

/** PATCH each object behind the pool; a missing version is fetched first. */
async function patchEach(
  env: Env,
  collection: 'items' | 'collections',
  updates: { key: string; fields: Record<string, unknown>; version?: number }[],
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  assertCap(updates.length, collection);
  const outcome: WriteOutcome = { succeeded: [], failed: [] };
  const results = await mapLimit(updates, resolveWriteConcurrency(env), async (u) => {
    const path = `/${collection}/${u.key}`;
    try {
      const pinned = u.version !== undefined;
      const version = u.version ?? (await readVersion(env, path, signal));
      await zsend(env, 'PATCH', path, u.fields, version, signal, { authoritativeVersion: pinned });
      return null;
    } catch (error) {
      return failureOf(u.key, error);
    }
  });
  updates.forEach((u, i) => {
    const failure = results[i];
    if (failure) outcome.failed.push(failure);
    else outcome.succeeded.push(u.key);
  });
  return outcome;
}

export function updateItems(
  env: Env,
  updates: { key: string; fields: Record<string, unknown>; version?: number }[],
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  return patchEach(env, 'items', updates, signal);
}

/** Recoverable delete: PATCH deleted=1. */
export function trashItems(env: Env, keys: string[], signal?: AbortSignal): Promise<WriteOutcome> {
  return patchEach(
    env,
    'items',
    keys.map((key) => ({ key, fields: { deleted: 1 } })),
    signal,
  );
}

export function restoreItems(env: Env, keys: string[], signal?: AbortSignal): Promise<WriteOutcome> {
  return patchEach(
    env,
    'items',
    keys.map((key) => ({ key, fields: { deleted: 0 } })),
    signal,
  );
}

/** PERMANENT delete. There is no undo. */
export async function destroyItems(env: Env, keys: string[], signal?: AbortSignal): Promise<WriteOutcome> {
  assertCap(keys.length, 'items');
  const results = await mapLimit(keys, resolveWriteConcurrency(env), async (key) => {
    const path = `/items/${key}`;
    try {
      const version = await readVersion(env, path, signal);
      await zsend(env, 'DELETE', path, undefined, version, signal);
      return null;
    } catch (error) {
      return failureOf(key, error);
    }
  });
  const outcome: WriteOutcome = { succeeded: [], failed: [] };
  keys.forEach((key, i) => {
    const failure = results[i];
    if (failure) outcome.failed.push(failure);
    else outcome.succeeded.push(key);
  });
  return outcome;
}

export async function createCollection(
  env: Env,
  draft: { name: string; parentCollection?: string },
  signal?: AbortSignal,
): Promise<{ key: string }> {
  const body = { name: draft.name, parentCollection: draft.parentCollection ?? false };
  const result = await createObjects(env, '/collections', [body], signal);
  const created = result.created[0];
  if (!created) throw new Error(`Collection was not created: ${result.failed[0]?.message ?? 'unknown failure'}`);
  return { key: created.key };
}

export async function updateCollection(
  env: Env,
  key: string,
  fields: Record<string, unknown>,
  version: number,
  signal?: AbortSignal,
): Promise<void> {
  await zsend(env, 'PATCH', `/collections/${key}`, fields, version, signal, { authoritativeVersion: true });
}

export async function destroyCollection(env: Env, key: string, signal?: AbortSignal): Promise<void> {
  const path = `/collections/${key}`;
  const version = await readVersion(env, path, signal);
  await zsend(env, 'DELETE', path, undefined, version, signal);
}
