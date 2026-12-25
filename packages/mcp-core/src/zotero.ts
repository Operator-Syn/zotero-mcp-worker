/**
 * Zotero Web API client.
 *
 * Reads are GET-only. Writes go through the versioned client at the bottom of
 * this file, which always sends If-Unmodified-Since-Version. There is no other
 * write path: tools must call these functions, never fetch directly.
 *
 * Docs: https://www.zotero.org/support/dev/web_api/v3/basics
 */

import type { McpCoreEnv } from './env';
import { type ReachAccess, type ReachGroup, resolveReach } from './reach';

const API_ORIGIN = 'https://api.zotero.org';
const API_VERSION = '3';

/**
 * Statuses whose Zotero body is the actionable explanation of our own bad
 * request: validation, not-found, version conflict. Every other status — 401
 * and 403 above all — may carry another library's id or a partner's key in its
 * body, so its body is dropped at construction and never stored or logged.
 */
const RELAYABLE_DETAIL_STATUS = new Set([400, 404, 409, 412, 413, 415, 428]);

/** Our own description of a failure. The upstream body is never interpolated. */
const STATUS_REASON: Record<number, string> = {
  400: 'Zotero rejected the request',
  401: 'the API key was rejected',
  403: 'the API key lacks access to this resource',
  404: 'the resource was not found',
  409: 'the write conflicts with the current state',
  412: 'the object was modified since the specified version',
  413: 'the request was too large',
  415: 'the media type was not accepted',
  428: 'a version is required for this write',
  429: 'the rate limit was exceeded',
  503: 'Zotero is temporarily unavailable',
};

/**
 * The request path with every library id and object key replaced: ids become
 * `:id` and anything that is not a plain lowercase resource word becomes
 * `:key`. Query strings are dropped. This is the only request detail an error
 * may name.
 */
function safePath(path: string): string {
  const bare = path.split('?')[0] ?? '';
  return bare
    .split('/')
    .map((segment) => {
      if (segment === '') return '';
      if (/^[a-z]+$/.test(segment)) return segment;
      return /^\d+$/.test(segment) ? ':id' : ':key';
    })
    .join('/');
}

/** Strip identifiers that can appear inside an otherwise actionable body. */
function scrubIdentifiers(text: string): string {
  return text.replace(/\blibrary\s+\d+/gi, 'library :id').replace(/\b[A-Z0-9]{8}\b/g, ':key');
}

/**
 * One upstream failure. Construction is the single redaction boundary: the
 * message carries status, our own reason and a sanitized request path — never
 * the body. `detail` holds the body only for `RELAYABLE_DETAIL_STATUS`, where
 * per-object write reporting needs Zotero's own explanation; it is never
 * logged, and auth failures leave it empty.
 */
export class ZoteroError extends Error {
  readonly status: number;
  readonly detail: string;
  /** The wait Zotero asked for, in whole seconds, when it sent one: `Retry-After` on a 429 or a 503. */
  readonly retryAfterSeconds: number | null;

  constructor(status: number, body: string, request?: { method: string; path: string }, pacing?: ReadPacingReport) {
    const detail = RELAYABLE_DETAIL_STATUS.has(status) ? scrubIdentifiers(body.slice(0, 400)) : '';
    const where = request === undefined ? '' : ` on ${request.method} ${safePath(request.path)}`;
    super(
      `Zotero API ${status}${where}: ${STATUS_REASON[status] ?? 'Zotero rejected the request'}` +
        (pacing === undefined ? '' : pacingSentence(pacing)),
    );
    this.name = 'ZoteroError';
    this.status = status;
    this.detail = detail;
    this.retryAfterSeconds = pacing?.askedSeconds ?? null;
  }
}

/** What a read that was refused for pacing did before it gave up; it is the whole of what the error may add. */
export interface ReadPacingReport {
  /** The wait Zotero asked for in whole seconds, or null when it named none. */
  askedSeconds: number | null;
  /** Retries this call made. */
  retries: number;
  /** Seconds this call spent waiting between attempts. */
  waitedSeconds: number;
}

function pacingSentence(report: ReadPacingReport): string {
  const asked =
    report.askedSeconds === null
      ? 'Zotero named no wait'
      : `Zotero asked for a wait of ${report.askedSeconds} seconds before the next request`;
  const tried = `this call retried ${report.retries} ${report.retries === 1 ? 'time' : 'times'}`;
  const waited = report.waitedSeconds > 0 ? ` and waited ${report.waitedSeconds} seconds in total` : '';
  return `. ${asked}; ${tried}${waited}. Try again after that wait, and ask for fewer items at once.`;
}

export interface ZoteroResponse<T> {
  data: T;
  total: number | null;
}

/** One Zotero library. Every client function takes one explicitly; none derives it from env. */
export interface LibraryTarget {
  type: 'user' | 'group';
  id: string;
  name?: string;
}

export interface LibraryPermissions {
  library: boolean;
  write: boolean;
  files?: boolean;
  notes?: boolean;
}

export interface LibraryInfo extends LibraryTarget {
  permissions: LibraryPermissions;
}

/**
 * The credential for one call. Built per request and never stored: the
 * plaintext key lives only as long as the request that carries it.
 */
export interface ZoteroAccess {
  /**
   * `tenant` resolves a library only through `reach`. `single-tenant` is the
   * deployment adapter, the only path that reads the deployment key and the
   * only one where the deployment default can apply.
   */
  mode: 'tenant' | 'single-tenant';
  /** The Zotero Web API key. Never logged, never cached, never returned. */
  apiKey: string;
  /** Cache identity: the tenant, never the key and never a library name. */
  tenantId: string;
  /** Credential version; changes when the stored credential is replaced or rotated. */
  keyVersion: number;
  /**
   * Deployment write concurrency carried for this call, so the batched client
   * never reaches back into `env`. The single-tenant adapter reads
   * ZOTERO_MAX_CONCURRENCY; a tenant request carries the same deployment value.
   */
  writeConcurrency?: number;
  /**
   * Tenant mode only: whether the tenant opted in to writes. Every tenant
   * access states it explicitly — the gate sets `true` only when the tenant row
   * says so and `false` otherwise — and the write guards require literally
   * `true`. `undefined` is a refusal in tenant mode, not a second policy: a
   * caller that bypasses the gate cannot write by omitting the field. The
   * single-tenant adapter leaves it unset, where ZOTERO_WRITE_ENABLED is the
   * switch.
   */
  writesOptIn?: boolean;
  /**
   * Tenant mode only: what this key can actually reach, as `/keys/current` and
   * `/users/<id>/groups` reported it. Library resolution uses this and nothing
   * else.
   */
  reach?: { userID: string; access: ReachAccess; groups: ReachGroup[] };
}

/** A per-request credential, or `McpCoreEnv` on the single-tenant deployment path (and its tests). */
export type ZoteroCredential = ZoteroAccess | McpCoreEnv;

const SINGLE_TENANT_ID = 'single-tenant';

function requireApiKey(access: ZoteroAccess): string {
  if (!access.apiKey) throw new Error('ZOTERO_API_KEY is not configured on this Worker');
  return access.apiKey;
}

/**
 * The single-tenant adapter. This is the only place the deployment's
 * `ZOTERO_API_KEY` is read; every request above it carries a `ZoteroAccess`.
 */
export function singleTenantAccess(env: McpCoreEnv): ZoteroAccess {
  return {
    mode: 'single-tenant',
    apiKey: String(env.ZOTERO_API_KEY ?? ''),
    tenantId: SINGLE_TENANT_ID,
    keyVersion: 0,
    writeConcurrency: resolveWriteConcurrency(env),
  };
}

/**
 * A credential is an access only when it carries both identity fields *and* a
 * valid mode. The mode is not decoration: `resolveTarget` keys its tenant branch
 * on it, so an object that has `apiKey` and `tenantId` but no mode would skip
 * that branch and resolve through the single-tenant resolver, reaching whatever
 * the deployment default points at. Guessing is the bug, so it is refused.
 */
function isAccess(value: ZoteroCredential): value is ZoteroAccess {
  const candidate = value as Partial<ZoteroAccess>;
  return (
    typeof candidate.apiKey === 'string' &&
    typeof candidate.tenantId === 'string' &&
    (candidate.mode === 'single-tenant' || candidate.mode === 'tenant')
  );
}

/** The shape of an access, whatever its mode claims to be. */
function looksLikeAccess(value: ZoteroCredential): boolean {
  const candidate = value as Partial<ZoteroAccess>;
  return typeof candidate.apiKey === 'string' && typeof candidate.tenantId === 'string';
}

function accessFrom(credential: ZoteroCredential): ZoteroAccess {
  if (isAccess(credential)) return credential;
  if (looksLikeAccess(credential)) {
    throw new Error(
      'Credential carries apiKey and tenantId but no valid mode; refusing to guess which deployment it belongs to',
    );
  }
  return singleTenantAccess(credential as McpCoreEnv);
}

/** `/groups/<id>` or `/users/<id>`, validated so a typo fails loudly. */
export function libraryPrefix(target: LibraryTarget): string {
  if (target.type !== 'group' && target.type !== 'user') {
    throw new Error(`Library type must be "group" or "user" (got "${String(target.type)}")`);
  }
  if (!/^\d+$/.test(target.id)) {
    throw new Error(`Library id must be numeric (got "${String(target.id)}")`);
  }
  return `/${target.type}s/${target.id}`;
}

// ---------------------------------------------------------------------------
// Read pacing. Zotero documents two ways a client is slowed down: a `429` (or a
// maintenance `503`) that may carry `Retry-After: <seconds>`, and a `Backoff:
// <seconds>` header that may ride any response and means "make no more requests
// for that long". It also asks for no more than four concurrent requests.
// https://www.zotero.org/support/dev/web_api/v3/basics#rate_limiting
//
// Everything here is bounded on purpose. A read retries at most twice, never
// waits longer than READ_RETRY_WAIT_CAP_MS for one wait or READ_RETRY_TOTAL_MS
// for all of them, and an upstream number past the cap is reported to the
// caller instead of slept on: a Worker request must not sit for a day because a
// header said so. Writes keep their own policy in `zsend`.
// ---------------------------------------------------------------------------

/** Attempts per read, the first included. */
const READ_MAX_ATTEMPTS = 3;
/** The longest single wait a read will sleep; a larger Retry-After is reported, not slept. */
export const READ_RETRY_WAIT_CAP_MS = 10_000;
/** The most a read will wait in total across its retries. */
export const READ_RETRY_TOTAL_MS = 15_000;
/** Zotero's own guidance: no more than four concurrent requests, here per credential. */
export const READ_CONCURRENCY = 4;
/** Bound on the module-scope pacing maps: one entry per tenant seen recently. */
const MAX_PACING_ENTRIES = 256;

/** Per credential: the instant before which Zotero asked us to stay quiet. */
const backoffUntil = new Map<string, number>();

interface ReadGate {
  active: number;
  waiting: Array<() => void>;
}
const readGates = new Map<string, ReadGate>();

/** Forget every pacing record (tests). */
export function clearReadPacing(): void {
  backoffUntil.clear();
  readGates.clear();
}

/** The identity pacing is kept under: the tenant, never the key. */
function pacingKey(access: ZoteroAccess): string {
  return `${access.mode}:${access.tenantId}`;
}

/** Take one of the credential's read slots, waiting in order when all are in use. */
async function acquireReadSlot(key: string, signal?: AbortSignal): Promise<() => void> {
  let gate = readGates.get(key);
  if (gate === undefined) {
    if (readGates.size >= MAX_PACING_ENTRIES) {
      for (const [name, candidate] of readGates) {
        if (candidate.active === 0 && candidate.waiting.length === 0) readGates.delete(name);
      }
    }
    gate = { active: 0, waiting: [] };
    readGates.set(key, gate);
  }
  const held = gate;
  if (held.active >= READ_CONCURRENCY) {
    await new Promise<void>((resolve, reject) => {
      const turn = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const at = held.waiting.indexOf(turn);
        if (at >= 0) held.waiting.splice(at, 1);
        reject(signal?.reason ?? new Error('aborted'));
      };
      held.waiting.push(turn);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  } else {
    held.active += 1;
  }
  // A waiter inherits the slot of the request that woke it, so `active` is unchanged on that path.
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = held.waiting.shift();
    if (next !== undefined) {
      next();
      return;
    }
    held.active -= 1;
    if (held.active === 0 && readGates.get(key) === held) readGates.delete(key);
  };
}

/** Raw seconds from a `Retry-After` or `Backoff` value (delta-seconds or an HTTP-date); null when absent or unparsable. */
function headerSeconds(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

function noteBackoff(key: string, headers: Headers): void {
  const seconds = headerSeconds(headers.get('Backoff'));
  if (seconds === null || seconds <= 0) return;
  if (backoffUntil.size >= MAX_PACING_ENTRIES) {
    const now = Date.now();
    for (const [name, until] of backoffUntil) if (until <= now) backoffUntil.delete(name);
    if (backoffUntil.size >= MAX_PACING_ENTRIES) return;
  }
  const until = Date.now() + Math.min(seconds * 1000, READ_RETRY_WAIT_CAP_MS);
  backoffUntil.set(key, Math.max(until, backoffUntil.get(key) ?? 0));
}

async function honourBackoff(key: string, signal?: AbortSignal): Promise<void> {
  const until = backoffUntil.get(key);
  if (until === undefined) return;
  const remaining = until - Date.now();
  if (remaining <= 0) {
    backoffUntil.delete(key);
    return;
  }
  await sleep(Math.min(remaining, READ_RETRY_WAIT_CAP_MS), signal);
}

/**
 * One paced GET: at most four in flight per credential, a pending `Backoff` honoured before the request, and a
 * 429 or 503 retried within the bounds above. Returns the first response that is not a retryable refusal, or
 * throws the `ZoteroError` for one that stays refused, carrying the wait Zotero asked for.
 */
async function pacedGet(
  access: ZoteroAccess,
  request: { path: string },
  send: () => Promise<Response>,
  signal?: AbortSignal,
): Promise<Response> {
  const key = pacingKey(access);
  let waitedMs = 0;
  for (let attempt = 1; ; attempt += 1) {
    await honourBackoff(key, signal);
    const release = await acquireReadSlot(key, signal);
    let response: Response;
    try {
      response = await send();
    } finally {
      release();
    }
    noteBackoff(key, response.headers);
    if (response.status !== 429 && response.status !== 503) return response;

    const asked = headerSeconds(response.headers.get('Retry-After')) ?? headerSeconds(response.headers.get('Backoff'));
    const planned = asked === null ? 1000 * 2 ** (attempt - 1) : asked * 1000;
    const report = (): ReadPacingReport => ({
      askedSeconds: asked,
      retries: attempt - 1,
      waitedSeconds: Math.round(waitedMs / 1000),
    });
    const spent =
      attempt >= READ_MAX_ATTEMPTS || planned > READ_RETRY_WAIT_CAP_MS || waitedMs + planned > READ_RETRY_TOTAL_MS;
    if (spent) {
      throw new ZoteroError(response.status, await response.text(), { method: 'GET', path: request.path }, report());
    }
    await response.body?.cancel().catch(() => {});
    await sleep(planned, signal);
    waitedMs += planned;
    await jitter(signal);
  }
}

/**
 * GET a Zotero resource in `library`, returning the parsed body plus the
 * Total-Results header (null when the endpoint does not report one).
 */
export async function zget<T>(
  credential: ZoteroCredential,
  library: LibraryTarget,
  path: string,
  params: Record<string, string | number | undefined> = {},
  signal?: AbortSignal,
): Promise<ZoteroResponse<T>> {
  const access = accessFrom(credential);
  const apiKey = requireApiKey(access);

  const url = new URL(API_ORIGIN + libraryPrefix(library) + path);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(name, String(value));
  }

  const response = await pacedGet(
    access,
    { path },
    () =>
      fetch(url.toString(), {
        method: 'GET',
        headers: {
          'Zotero-API-Version': API_VERSION,
          'Zotero-API-Key': apiKey,
          Accept: 'application/json',
        },
        signal: signal ?? null,
      }),
    signal,
  );

  const totalHeader = response.headers.get('Total-Results');
  const total = totalHeader === null ? null : Number(totalHeader);

  if (!response.ok) {
    const body = await response.text();
    throw new ZoteroError(response.status, body, { method: 'GET', path });
  }

  const data = (await response.json()) as T;
  return { data, total: Number.isFinite(total) ? total : null };
}

// ---------------------------------------------------------------------------
// File reads. Zotero answers `/items/<key>/file` with a 302 to pre-signed S3
// storage and Workers `fetch` follows that by default, so one call returns the
// bytes. They are never handed back to a client: the size cap and the PDF
// signature are checked here, and the caller decides where they are stored.
// ---------------------------------------------------------------------------

/** Cap on one downloaded attachment: 50 MB. Checked against Content-Length first, then enforced while reading. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

export interface ZoteroFile {
  bytes: Uint8Array;
  contentType: string | null;
}

/** `%PDF-` — the only evidence that a body is a PDF, whatever its label says. */
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d];

function isPdf(bytes: Uint8Array): boolean {
  return PDF_SIGNATURE.every((byte, index) => bytes[index] === byte);
}

function tooLarge(key: string, size: number | null): Error {
  return new Error(
    `Refused: ${key}'s file ${size === null ? 'exceeds' : `declares ${size} bytes, over`} the ` +
      `${MAX_FILE_BYTES} byte (50 MB) cap. Nothing was downloaded.`,
  );
}

/** Read a response body, refusing once it passes the cap instead of buffering it whole. */
async function readBounded(response: Response, key: string): Promise<Uint8Array> {
  const declaredHeader = response.headers.get('content-length');
  const declared = declaredHeader === null ? null : Number(declaredHeader);
  if (declared !== null && Number.isFinite(declared) && declared > MAX_FILE_BYTES) {
    // Do not await the cancel: its rejection (a stream that cannot be drained)
    // must not replace the refusal we are about to report.
    response.body?.cancel().catch(() => {});
    throw tooLarge(key, declared);
  }

  const body = response.body;
  if (body === null) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_FILE_BYTES) throw tooLarge(key, bytes.byteLength);
    return bytes;
  }

  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > MAX_FILE_BYTES) {
      await reader.cancel();
      throw tooLarge(key, null);
    }
    parts.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

/**
 * The stored bytes of an attachment, refusing everything that is not a PDF of a
 * sane size. A 404 means Zotero holds no file for the key (a link, or never
 * uploaded) and a 403 means the key lacks file read access — both are reported
 * as themselves, not as an empty body.
 */
export async function zgetFile(
  credential: ZoteroCredential,
  library: LibraryTarget,
  key: string,
  signal?: AbortSignal,
): Promise<ZoteroFile> {
  const access = accessFrom(credential);
  const apiKey = requireApiKey(access);

  const url = `${API_ORIGIN}${libraryPrefix(library)}/items/${encodeURIComponent(key)}/file`;
  const response = await pacedGet(
    access,
    { path: `/items/${key}/file` },
    () =>
      fetch(url, {
        method: 'GET',
        headers: {
          'Zotero-API-Version': API_VERSION,
          'Zotero-API-Key': apiKey,
          Accept: 'application/pdf',
        },
        signal: signal ?? null,
      }),
    signal,
  );

  if (!response.ok) {
    if (response.status === 404) {
      throw new Error(
        `${key} has no stored file in Zotero (404). The attachment may be a link rather than a stored file, or its file was never uploaded. Nothing was downloaded.`,
      );
    }
    if (response.status === 403) {
      throw new Error(
        `Zotero refused access to ${key}'s file (403): the API key lacks file read access for this library. Nothing was downloaded.`,
      );
    }
    throw new ZoteroError(response.status, await response.text(), {
      method: 'GET',
      path: `/items/${key}/file`,
    });
  }

  const rawType = response.headers.get('content-type');
  const contentType = rawType === null ? null : (rawType.split(';')[0] ?? '').trim().toLowerCase();
  if (contentType !== null && !contentType.includes('pdf')) {
    response.body?.cancel().catch(() => {});
    throw new Error(
      `Refused (415 unsupported media type): the file served for ${key} is "${contentType}", not a PDF. Nothing was downloaded.`,
    );
  }

  const bytes = await readBounded(response, key);
  if (!isPdf(bytes)) {
    throw new Error(
      `Refused: ${key}'s body does not start with "%PDF-", so it is not a PDF however it was labelled. Nothing was downloaded.`,
    );
  }
  return { bytes, contentType: contentType ?? 'application/pdf' };
}

// ---------------------------------------------------------------------------
// Library discovery. Account and group metadata changes rarely, and a Worker
// isolate is reused across requests, so it is cached at module scope.
// ---------------------------------------------------------------------------

const LIBRARY_CACHE_TTL_MS = 60_000;
/** Bound the module-scope map: one entry per tenant credential seen in the last minute. */
const MAX_METADATA_CACHE_ENTRIES = 256;

interface KeyAccess {
  user?: { library?: boolean; files?: boolean; notes?: boolean; write?: boolean };
  groups?: Record<string, { library?: boolean; write?: boolean }>;
}

interface AccountMetadata {
  userID: string;
  username: string;
  access: KeyAccess;
  groups: { id: string; name: string }[];
}

interface MetadataCacheEntry {
  /** SHA-256 of the key, so a module-scope map never holds the key itself. */
  fingerprint: string;
  expires: number;
  promise: Promise<AccountMetadata>;
}

const metadataCache = new Map<string, MetadataCacheEntry>();

/** Drop the cached account/group metadata (tests, or after changing key access). */
export function clearLibraryCache(): void {
  metadataCache.clear();
}

/** Cache identity: tenant + credential version. Never the key, never a library name. */
function metadataCacheKey(access: ZoteroAccess): string {
  return `${access.tenantId}\u0000${access.keyVersion}`;
}

async function keyFingerprint(apiKey: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(apiKey));
  let hex = '';
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

async function zotJson<T>(access: ZoteroAccess, path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(API_ORIGIN + path, {
    method: 'GET',
    headers: {
      'Zotero-API-Version': API_VERSION,
      'Zotero-API-Key': requireApiKey(access),
      Accept: 'application/json',
    },
    signal: signal ?? null,
  });
  if (!response.ok) {
    throw new ZoteroError(response.status, await response.text(), { method: 'GET', path });
  }
  return (await response.json()) as T;
}

async function fetchMetadata(access: ZoteroAccess, signal?: AbortSignal): Promise<AccountMetadata> {
  const key = await zotJson<{ userID?: number | string; username?: string; access?: KeyAccess }>(
    access,
    '/keys/current',
    signal,
  );
  if (key.userID === undefined || !/^\d+$/.test(String(key.userID))) {
    throw new Error('Zotero did not report a userID for this key');
  }
  const userID = String(key.userID);
  const groups = await zotJson<{ id: number | string; data?: { name?: string } }[]>(
    access,
    `/users/${userID}/groups?limit=100`,
    signal,
  );
  return {
    userID,
    username: key.username ?? '',
    access: key.access ?? {},
    groups: groups.map((g) => ({ id: String(g.id), name: g.data?.name ?? '' })),
  };
}

/**
 * Cached for 60s per tenant credential; concurrent callers share one in-flight
 * fetch. The key is `tenantId` + `keyVersion` and the entry stores a
 * fingerprint, never the key, so two tenants can never share metadata. The
 * shared fetch is deliberately not tied to any one caller's AbortSignal, so one
 * cancelled request cannot fail the others; a failure is never cached.
 */
async function accountMetadata(access: ZoteroAccess): Promise<AccountMetadata> {
  const cacheKey = metadataCacheKey(access);
  const fingerprint = await keyFingerprint(requireApiKey(access));
  const now = Date.now();
  const cached = metadataCache.get(cacheKey);
  if (cached !== undefined && cached.fingerprint === fingerprint && cached.expires > now) {
    return cached.promise;
  }

  const promise = fetchMetadata(access);
  const entry: MetadataCacheEntry = { fingerprint, expires: now + LIBRARY_CACHE_TTL_MS, promise };
  if (!metadataCache.has(cacheKey) && metadataCache.size >= MAX_METADATA_CACHE_ENTRIES) {
    const oldest = metadataCache.keys().next().value;
    if (oldest !== undefined) metadataCache.delete(oldest);
  }
  metadataCache.set(cacheKey, entry);
  promise.catch(() => {
    if (metadataCache.get(cacheKey) === entry) metadataCache.delete(cacheKey);
  });
  return promise;
}

/** Race a shared promise against the caller's own signal. */
function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/**
 * The reachable set for a tenant credential, built from the one cached metadata
 * fetch. This exists so the tenant gate has no reason to call `/keys/current` or
 * `/users/<id>/groups` itself: two code paths asking Zotero "what can this key
 * reach" can disagree inside the cache TTL, and the disagreement would be a
 * routing difference, which is the one thing this module refuses to improvise.
 */
export async function tenantReach(
  access: ZoteroAccess,
  signal?: AbortSignal,
): Promise<{ userID: string; access: KeyAccess; groups: { id: string; name: string }[] }> {
  const meta = await withSignal(accountMetadata(access), signal);
  return { userID: meta.userID, access: meta.access, groups: meta.groups };
}

/** The account's own library, plus every group the key can reach, with the key's permissions for each. */
export async function listLibraries(credential: ZoteroCredential, signal?: AbortSignal): Promise<LibraryInfo[]> {
  const meta = await withSignal(accountMetadata(accessFrom(credential)), signal);
  const user = meta.access.user ?? {};
  const out: LibraryInfo[] = [
    {
      type: 'user',
      id: meta.userID,
      name: meta.username,
      permissions: {
        library: user.library === true,
        write: user.write === true,
        files: user.files === true,
        notes: user.notes === true,
      },
    },
  ];
  for (const g of meta.groups) {
    const access = meta.access.groups?.[g.id] ?? meta.access.groups?.all;
    out.push({
      type: 'group',
      id: g.id,
      name: g.name,
      permissions: { library: access?.library === true, write: access?.write === true },
    });
  }
  return out;
}

const USER_SELECTORS = new Set(['user', 'mine', 'me', '0']);

// ---------------------------------------------------------------------------
// Single-tenant resolver. This is the only code that may consult the
// deployment default; the tenant path below cannot reach it.
// ---------------------------------------------------------------------------

/**
 * The deployment default. ZOTERO_LIBRARY_TYPE/ZOTERO_LIBRARY_ID, when set,
 * are used with no network call (a half-set or malformed pair fails loudly);
 * when both are absent the default is the account's own library (ZOTERO_USER_ID
 * when configured, otherwise looked up from the key).
 */
async function defaultLibrary(env: McpCoreEnv, access: ZoteroAccess, signal?: AbortSignal): Promise<LibraryTarget> {
  const type = String(env.ZOTERO_LIBRARY_TYPE ?? '')
    .trim()
    .toLowerCase();
  const id = String(env.ZOTERO_LIBRARY_ID ?? '').trim();
  if (type === '' && id === '') {
    // ZOTERO_USER_ID is optional: only needed when the account id cannot be discovered from the key.
    const configured = String(env.ZOTERO_USER_ID ?? '').trim();
    if (/^\d+$/.test(configured)) return { type: 'user', id: configured };
    const meta = await withSignal(accountMetadata(access), signal);
    return { type: 'user', id: meta.userID, name: meta.username };
  }
  if (type !== 'group' && type !== 'user') {
    throw new Error(`ZOTERO_LIBRARY_TYPE must be "group" or "user" (got "${env.ZOTERO_LIBRARY_TYPE ?? ''}")`);
  }
  if (!/^\d+$/.test(id)) {
    throw new Error(`ZOTERO_LIBRARY_ID must be a numeric id (got "${env.ZOTERO_LIBRARY_ID ?? ''}")`);
  }
  return { type, id };
}

function describeLibraries(libraries: LibraryInfo[]): string {
  return libraries
    .map((l) => `${l.type === 'user' ? 'user' : 'group'} ${l.id}${l.name ? ` "${l.name}"` : ''}`)
    .join('; ');
}

/**
 * Turn a model-supplied selector into a library on the single-tenant
 * deployment. Empty -> deployment default; user/mine/me/0 -> the account's
 * library; digits -> the account id (user) or a group id (accepted even if
 * unlisted, since access may be granted later); otherwise a group name, exact
 * then unique substring, case-insensitive.
 */
async function resolveSingleTenantTarget(
  env: McpCoreEnv,
  access: ZoteroAccess,
  selector?: string,
  signal?: AbortSignal,
): Promise<LibraryTarget> {
  const raw = (selector ?? '').trim();
  if (raw === '') return defaultLibrary(env, access, signal);

  const lower = raw.toLowerCase();
  const meta = await withSignal(accountMetadata(access), signal);
  const own: LibraryTarget = { type: 'user', id: meta.userID, name: meta.username };

  if (USER_SELECTORS.has(lower)) return own;
  if (/^\d+$/.test(raw)) {
    return raw === meta.userID ? own : { type: 'group', id: raw, name: meta.groups.find((g) => g.id === raw)?.name };
  }

  const exact = meta.groups.filter((g) => g.name.toLowerCase() === lower);
  const matches = exact.length > 0 ? exact : meta.groups.filter((g) => g.name.toLowerCase().includes(lower));
  const [only] = matches;
  if (matches.length === 1 && only) return { type: 'group', id: only.id, name: only.name };

  const available = describeLibraries(await listLibraries(access, signal));
  throw new Error(
    matches.length > 1
      ? `Library "${raw}" is ambiguous (matches ${matches.map((g) => `"${g.name}"`).join(', ')}). Available libraries: ${available}`
      : `No library matches "${raw}". Available libraries: ${available}`,
  );
}

/** Single-tenant entry point, unchanged for the deployment path and its tests. */
export async function resolveLibrary(env: McpCoreEnv, selector?: string, signal?: AbortSignal): Promise<LibraryTarget> {
  return resolveSingleTenantTarget(env, singleTenantAccess(env), selector, signal);
}

// ---------------------------------------------------------------------------
// Per-request resolution. Tenant mode is decided by reach.ts and by nothing
// else: there is no import of the single-tenant resolver above.
// ---------------------------------------------------------------------------

/**
 * Resolve a model-supplied selector for one request. In tenant mode only
 * `access.reach` decides: the deployment default, an unlisted numeric group id
 * and membership-based name lookup have no path here. A refusal is thrown
 * before any Zotero request is attempted.
 */
export async function resolveTarget(
  env: McpCoreEnv,
  access: ZoteroAccess,
  selector?: string,
  signal?: AbortSignal,
): Promise<LibraryTarget> {
  if (access.mode === 'tenant') {
    const reach = access.reach;
    if (reach === undefined) {
      throw new Error('Tenant access is missing its reachable set; refusing to resolve a library');
    }
    const result = resolveReach({ userID: reach.userID, access: reach.access, groups: reach.groups, selector });
    if (!result.ok) throw new Error(result.error);
    const { type, id, name } = result.target;
    return name === undefined ? { type, id } : { type, id, name };
  }
  return resolveSingleTenantTarget(env, access, selector, signal);
}

/**
 * What an omitted `library` means, for the [default] marker in
 * zotero_libraries. Tenant mode answers from `reach` and returns undefined when
 * the key does not grant the account's own library; it never consults the
 * deployment default.
 */
export async function implicitLibrary(
  env: McpCoreEnv,
  access: ZoteroAccess,
  signal?: AbortSignal,
): Promise<LibraryTarget | undefined> {
  if (access.mode === 'tenant') {
    const reach = access.reach;
    if (reach === undefined) return undefined;
    const result = resolveReach({ userID: reach.userID, access: reach.access, groups: reach.groups });
    if (!result.ok) return undefined;
    const { type, id, name } = result.target;
    return name === undefined ? { type, id } : { type, id, name };
  }
  return resolveSingleTenantTarget(env, access, undefined, signal);
}

// ---------------------------------------------------------------------------
// Write client. Everything below issues POST/PATCH/DELETE; the read path above
// is unchanged. Zotero requires If-Unmodified-Since-Version on every write that
// modifies an existing object (428 otherwise), so the version is always sent.
// ---------------------------------------------------------------------------

export type WriteMethod = 'POST' | 'PATCH' | 'DELETE';

/**
 * Zotero's write token: 16 random bytes as 32 hexadecimal characters. The
 * server caches a successful token for 12 hours and rejects a replay with
 * `412`; it is defined for unversioned write requests only, so it is never sent
 * beside `If-Unmodified-Since-Version`.
 */
const WRITE_TOKEN_PATTERN = /^[0-9a-fA-F]{32}$/;

export function isValidWriteToken(value: unknown): value is string {
  return typeof value === 'string' && WRITE_TOKEN_PATTERN.test(value);
}

/**
 * A fresh token for one create call. Random, never derived from the body: two
 * intentional creates of identical fields must not share a token, because the
 * second would then be reported as a replay of the first.
 */
export function generateWriteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface WriteOptions {
  /**
   * The caller pinned the version, so a `412` is a conflict to report rather
   * than a stale version to refresh.
   */
  authoritativeVersion?: boolean;
  /** `Zotero-Write-Token` for an unversioned create. Dropped when a version is sent. */
  writeToken?: string;
}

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
  /**
   * Zotero rejected the write token because it already completed a create:
   * those objects exist, and no key came back for them. Not a failure and not a
   * success with a key; the caller is told to search rather than re-create.
   */
  alreadyApplied: { index: number; message: string }[];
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
 * A `412` on a request that carried a write token. The token is already cached
 * for a successful create, so the object exists — but Zotero returns no key
 * with this rejection, and this is not a failure to retry: a second request is
 * exactly the duplicate the header prevents.
 */
export class WriteTokenReused extends Error {
  readonly code = 'write_token_reused';

  constructor() {
    super(
      'This write token already completed a create in this library, so the object already exists and nothing was created now. ' +
        'Zotero returns no key for a replayed token — search the library for the item instead of creating it again.',
    );
    this.name = 'WriteTokenReused';
  }
}

const WRITE_OPT_IN_REFUSAL = 'Write refused: writes are not enabled for this account.';

/**
 * The key's write grant on one target library, read from the reachable set the
 * gate already cached. `undefined` in single-tenant mode, where write authority
 * is the deployment key plus ZOTERO_WRITE_ENABLED and there is no per-library
 * grant to consult. A tenant access with no reachable set grants nothing.
 */
export function libraryWriteGrant(access: ZoteroAccess, library: LibraryTarget): boolean | undefined {
  if (access.mode !== 'tenant') return undefined;
  const reach = access.reach;
  if (reach === undefined) return false;
  const permissions =
    library.type === 'user' ? reach.access.user : (reach.access.groups?.[library.id] ?? reach.access.groups?.all);
  return permissions?.write === true;
}

/**
 * Refuse before any write leaves: a tenant whose access does not say it opted
 * in — absent and `false` alike — and a key whose grant does not cover this
 * library. "Nobody said this tenant opted in" reads as "it has not", so an
 * access built without the field fails closed instead of falling through to the
 * key's grant. The grant is per target, because a key can write its own library
 * and not a group it only reads. Single-tenant mode is untouched
 * (ZOTERO_WRITE_ENABLED is its switch), and no message names the key.
 */
export function assertWriteAllowed(access: ZoteroAccess, library: LibraryTarget): void {
  if (access.mode !== 'tenant') return;
  if (access.writesOptIn !== true) throw new Error(WRITE_OPT_IN_REFUSAL);
  if (libraryWriteGrant(access, library) === true) return;
  const target = library.type === 'user' ? 'your own library' : `group ${library.id}`;
  throw new Error(`Write refused: this Zotero key has no write access to ${target}. Reads still work.`);
}

/**
 * One authenticated write. `path` is relative to the library prefix. Retries
 * (3 attempts total): 429/503 honour Retry-After (capped at 10s). A 412 is
 * retried only when we fetched the version ourselves — an explicit caller
 * version is a concurrency guard, so a 412 there surfaces as a conflict instead
 * of silently overwriting whoever got there first. POST is never retried on 412,
 * and a 412 on a request carrying a write token is a replay of a create that
 * already landed, reported as `WriteTokenReused` and never retried. A `Backoff`
 * header delays the return so the next request waits.
 */
export async function zsend(
  credential: ZoteroCredential,
  library: LibraryTarget,
  method: WriteMethod,
  path: string,
  body: unknown,
  version?: number,
  signal?: AbortSignal,
  options?: WriteOptions,
): Promise<WriteResponse> {
  const access = accessFrom(credential);
  // The single choke point every mutation passes, so a caller that reached the
  // client without a tool cannot write a library its key does not grant.
  assertWriteAllowed(access, library);
  const apiKey = requireApiKey(access);

  const url = API_ORIGIN + libraryPrefix(library) + path;
  let currentVersion = version;
  /**
   * A version the *caller* pinned is a precondition: a 412 then means someone
   * else edited the object, and overwriting them silently is the bug optimistic
   * concurrency exists to prevent. A version this client fetched for itself is
   * just a starting point, so a 412 there is retried with the fresh version.
   */
  const versionIsAuthoritative = options?.authoritativeVersion === true;
  /**
   * Only an unversioned request may carry a write token; Zotero calls the
   * header redundant beside `If-Unmodified-Since-Version`. The client owns
   * that decision so no caller can pair the two.
   */
  const writeToken = version === undefined ? options?.writeToken : undefined;

  for (let attempt = 1; ; attempt++) {
    const headers: Record<string, string> = {
      'Zotero-API-Version': API_VERSION,
      'Zotero-API-Key': apiKey,
      Accept: 'application/json',
    };
    if (currentVersion !== undefined) headers['If-Unmodified-Since-Version'] = String(currentVersion);
    if (writeToken !== undefined) headers['Zotero-Write-Token'] = writeToken;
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

    const failure = new ZoteroError(response.status, await response.text(), { method, path });

    // A 412 on a request that carried a write token is not a stale version: an
    // unversioned create has no version precondition, so the token is what
    // failed, and it is cached because that create already succeeded. Retrying
    // would create the duplicate this header exists to prevent, and there is no
    // key to report, so the outcome is distinct rather than a failure list.
    if (response.status === 412 && writeToken !== undefined) throw new WriteTokenReused();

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
      currentVersion = await readVersion(access, library, path, signal);
      await jitter(signal);
      continue;
    }

    throw failure;
  }
}

/** Current `version` of an object, trashed or not. */
async function readVersion(
  access: ZoteroAccess,
  library: LibraryTarget,
  path: string,
  signal?: AbortSignal,
): Promise<number> {
  const { data } = await zget<{ version?: number }>(access, library, path, { includeTrashed: 1 }, signal);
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
export function resolveWriteConcurrency(env: McpCoreEnv): number {
  const parsed = Number.parseInt(String(env.ZOTERO_MAX_CONCURRENCY ?? '').trim(), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_CONCURRENCY;
  return Math.min(10, Math.max(1, parsed));
}

/** Writes are on unless the deployment explicitly turns them off. */
export function writesEnabled(env: McpCoreEnv): boolean {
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

/**
 * One object's line after Zotero answered. A relayable status keeps Zotero's
 * own explanation. An auth refusal has no stored detail — that body may name
 * another library — and it is definite: nothing was written and the same key
 * will be refused again, so it must not borrow the "may have succeeded"
 * warning reserved for an outcome that is genuinely unknown.
 */
function zoteroFailureMessage(error: ZoteroError): string {
  if (error.detail !== '') return error.detail;
  if (error.status === 401 || error.status === 403) {
    return `${error.message}. The write was refused, so nothing was changed; retrying will not help until the key's access changes.`;
  }
  return error.message;
}

function failureOf(key: string, error: unknown): WriteOutcome['failed'][number] {
  if (error instanceof ZoteroError) {
    return { key, status: error.status, message: zoteroFailureMessage(error) };
  }
  if (error instanceof UncertainOutcome) {
    // `detail` is the unparsable 2xx body; an empty one must not leave the
    // sentence starting at the dash.
    const detail = error.detail.trim() === '' ? 'outcome unknown' : error.detail;
    return {
      key,
      status: 'unknown',
      message: `${detail} — the write may have succeeded; read the object before retrying`,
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

export interface CreateOptions {
  /** The token this create is keyed by. Omitted means the create is not protected against a replay. */
  writeToken?: string;
}

/**
 * One token per POST. A create larger than one batch costs several requests and
 * Zotero caches a token per request, so the second POST cannot reuse the
 * first's. Later chunks derive theirs from the call's token and the chunk index:
 * deterministic, so replaying the whole call is still recognised, and never
 * payload-derived, so two intentional identical creates keep different tokens.
 */
function chunkToken(token: string, index: number): string {
  if (index === 0) return token;
  return token.slice(0, 28) + (index & 0xffff).toString(16).padStart(4, '0');
}

async function createObjects(
  access: ZoteroAccess,
  library: LibraryTarget,
  path: string,
  drafts: unknown[],
  signal?: AbortSignal,
  writeToken?: string,
): Promise<CreateOutcome> {
  const chunks = chunk(drafts, CHUNK_SIZE);
  const concurrency = access.writeConcurrency ?? DEFAULT_CONCURRENCY;
  const outcomes = await mapLimit(chunks, concurrency, async (objects, c): Promise<CreateOutcome> => {
    const offset = c * CHUNK_SIZE;
    const token = writeToken === undefined ? undefined : chunkToken(writeToken, c);
    try {
      const { json } = await zsend(access, library, 'POST', path, objects, undefined, signal, { writeToken: token });
      const result = (json ?? {}) as MultiWriteResult;
      const created = Object.entries(result.success ?? {}).map(([i, key]) => ({ index: offset + Number(i), key }));
      const failed = Object.entries(result.failed ?? {}).map(([i, f]) => ({
        index: offset + Number(i),
        message: f.message ?? 'unknown failure',
      }));
      return { created, alreadyApplied: [], failed };
    } catch (error) {
      // A replayed token means the earlier create landed; reporting it as a
      // plain failure invites exactly the retry that would duplicate it.
      if (error instanceof WriteTokenReused) {
        return {
          created: [],
          alreadyApplied: objects.map((_, i) => ({ index: offset + i, message: error.message })),
          failed: [],
        };
      }
      // Only a Zotero verdict is a definite failure. Anything else (network
      // reset while reading the response, unparsable 2xx, abort) leaves the
      // outcome unknown, and calling that "failed" invites a retry that would
      // duplicate every object the server actually created.
      const message =
        error instanceof ZoteroError
          ? zoteroFailureMessage(error)
          : `outcome unknown — the write may have succeeded; verify before retrying (${error instanceof Error ? error.message : String(error)})`;
      return { created: [], alreadyApplied: [], failed: objects.map((_, i) => ({ index: offset + i, message })) };
    }
  });
  const byIndex = <T extends { index: number }>(entries: T[]) => entries.sort((a, b) => a.index - b.index);
  return {
    created: byIndex(outcomes.flatMap((o) => o.created)),
    alreadyApplied: byIndex(outcomes.flatMap((o) => o.alreadyApplied)),
    failed: byIndex(outcomes.flatMap((o) => o.failed)),
  };
}

export async function createItems(
  credential: ZoteroCredential,
  library: LibraryTarget,
  drafts: Record<string, unknown>[],
  signal?: AbortSignal,
  options?: CreateOptions,
): Promise<CreateOutcome> {
  assertCap(drafts.length, 'items');
  return createObjects(accessFrom(credential), library, '/items', drafts, signal, options?.writeToken);
}

/** PATCH each object behind the pool; a missing version is fetched first. */
async function patchEach(
  access: ZoteroAccess,
  library: LibraryTarget,
  collection: 'items' | 'collections',
  updates: { key: string; fields: Record<string, unknown>; version?: number }[],
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  assertCap(updates.length, collection);
  const outcome: WriteOutcome = { succeeded: [], failed: [] };
  const concurrency = access.writeConcurrency ?? DEFAULT_CONCURRENCY;
  const results = await mapLimit(updates, concurrency, async (u) => {
    const path = `/${collection}/${u.key}`;
    try {
      const pinned = u.version !== undefined;
      const version = u.version ?? (await readVersion(access, library, path, signal));
      await zsend(access, library, 'PATCH', path, u.fields, version, signal, { authoritativeVersion: pinned });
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
  credential: ZoteroCredential,
  library: LibraryTarget,
  updates: { key: string; fields: Record<string, unknown>; version?: number }[],
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  return patchEach(accessFrom(credential), library, 'items', updates, signal);
}

/** Recoverable delete: PATCH deleted=1. */
export function trashItems(
  credential: ZoteroCredential,
  library: LibraryTarget,
  keys: string[],
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  return patchEach(
    accessFrom(credential),
    library,
    'items',
    keys.map((key) => ({ key, fields: { deleted: 1 } })),
    signal,
  );
}

export function restoreItems(
  credential: ZoteroCredential,
  library: LibraryTarget,
  keys: string[],
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  return patchEach(
    accessFrom(credential),
    library,
    'items',
    keys.map((key) => ({ key, fields: { deleted: 0 } })),
    signal,
  );
}

/** PERMANENT delete. There is no undo. */
export async function destroyItems(
  credential: ZoteroCredential,
  library: LibraryTarget,
  keys: string[],
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  const access = accessFrom(credential);
  assertCap(keys.length, 'items');
  const concurrency = access.writeConcurrency ?? DEFAULT_CONCURRENCY;
  const results = await mapLimit(keys, concurrency, async (key) => {
    const path = `/items/${key}`;
    try {
      const version = await readVersion(access, library, path, signal);
      await zsend(access, library, 'DELETE', path, undefined, version, signal);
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
  credential: ZoteroCredential,
  library: LibraryTarget,
  draft: { name: string; parentCollection?: string },
  signal?: AbortSignal,
  options?: CreateOptions,
): Promise<{ key: string }> {
  const body = { name: draft.name, parentCollection: draft.parentCollection ?? false };
  const result = await createObjects(
    accessFrom(credential),
    library,
    '/collections',
    [body],
    signal,
    options?.writeToken,
  );
  const created = result.created[0];
  if (!created) {
    throw new Error(
      result.alreadyApplied[0]?.message ??
        `Collection was not created: ${result.failed[0]?.message ?? 'unknown failure'}`,
    );
  }
  return { key: created.key };
}

export async function updateCollection(
  credential: ZoteroCredential,
  library: LibraryTarget,
  key: string,
  fields: Record<string, unknown>,
  version: number,
  signal?: AbortSignal,
): Promise<void> {
  await zsend(accessFrom(credential), library, 'PATCH', `/collections/${key}`, fields, version, signal, {
    authoritativeVersion: true,
  });
}

export async function destroyCollection(
  credential: ZoteroCredential,
  library: LibraryTarget,
  key: string,
  signal?: AbortSignal,
): Promise<void> {
  const access = accessFrom(credential);
  const path = `/collections/${key}`;
  const version = await readVersion(access, library, path, signal);
  await zsend(access, library, 'DELETE', path, undefined, version, signal);
}
