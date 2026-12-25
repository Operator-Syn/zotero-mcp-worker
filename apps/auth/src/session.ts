/**
 * The browser session behind `/connect`.
 *
 * This is not the OAuth grant. A grant authenticates a client to the resource
 * server; this cookie authenticates a person browsing Connect. Its value is an
 * opaque random id and nothing else: the account it names and its expiry live
 * in `OAUTH_KV` under `connect_session:<id>`, so no Worker downstream can read
 * an account out of the cookie or forge one. The MCP Worker, which owns the key
 * endpoints, learns the account only by asking this Worker's
 * `validateConnectSession` over the Service Binding.
 *
 * The Connect sign-in `state` remains HMAC-signed under the `connect_session`
 * purpose. It names a random one-use id in `OAUTH_KV`, carries the Google nonce
 * and an expiry, and never an account id. The browser that started the sign-in
 * also holds a `connect_nonce` cookie; only its hash is stored with the state,
 * so a state minted in one browser cannot be completed in another.
 *
 * An unknown, expired, already-used or malformed id is absent. There is no
 * fallback to an anonymous-but-allowed session.
 *
 * KV is the fast path and D1 is the fallback (issue #79). KV fails an operation past its plan's daily limit and is
 * eventually consistent, so every session also has a row in `connect_sessions`, keyed by the SHA-256 of the id, and
 * every one-use state has a row in `connect_states`, which is the ledger a conditional `DELETE ... RETURNING`
 * consumes atomically. KV keeps a copy of each for the fast read; a KV read that misses or fails asks D1; a D1 hit
 * is put back into KV. When neither store can answer, the caller gets `SessionStoreUnavailable`, which is not a
 * sign-out: it is "try again", and the routes say `503`. The OAuth grants and tokens are not here and stay in KV.
 */

import { decodeBase64url, encodeBase64url } from './base64url';
import { signValue, verifyValue } from './state';

/** Both stores a session or a state may live in. KV is asked first; D1 answers when KV cannot. */
export interface SessionStores {
  kv: KVNamespace;
  db: D1Database;
}

/** Neither store could answer. The request is not refused as a sign-out; it is told to try again. */
export class SessionStoreUnavailable extends Error {
  constructor(message: string, options?: { cause: unknown }) {
    super(message, options);
    this.name = 'SessionStoreUnavailable';
  }
}

export const CONNECT_SESSION_COOKIE = 'connect_session';
export const CONNECT_NONCE_COOKIE = 'connect_nonce';
/**
 * A session slides: every use pushes its end out to `IDLE` from now, so it ends after thirty days without use. It is
 * capped: it never outlives `MAX` from sign-in, however it is used, so a year is the longest anyone stays signed in
 * without signing in again. The cookie's `Max-Age` is `MAX` and the KV record decides what is actually live, which is
 * why no response has to re-issue the cookie to renew it. `RENEW_STEP` bounds the writes: a renewal that would move
 * the end by less than a day is skipped, because the dashboard validates the session on every poll.
 */
export const CONNECT_SESSION_IDLE_SECONDS = 30 * 24 * 60 * 60;
export const CONNECT_SESSION_MAX_SECONDS = 365 * 24 * 60 * 60;
export const CONNECT_SESSION_RENEW_STEP_SECONDS = 24 * 60 * 60;
export const CONNECT_STATE_TTL_SECONDS = 10 * 60;
/**
 * How long a session's KV copy lives while its D1 row holds the real end. A day, so a copy that a failed delete left
 * behind is bounded and a KV copy that expired is rebuilt from D1 at most once a day per session. It is not the
 * session's lifetime: that is `expiresAt`. KV cannot take a TTL under 60 seconds.
 */
export const CONNECT_SESSION_KV_COPY_SECONDS = 24 * 60 * 60;
const KV_MIN_TTL_SECONDS = 60;
/**
 * A signed-out session leaves a revocation tombstone in `connect_sessions`: its row stays, with `expires_at` set to
 * this value, so a renewal already in flight cannot insert the row back. Reads treat it as ended; the sweep keeps it
 * until the session would have reached its one-year cap anyway (`signed_in_at + MAX`).
 */
const REVOKED_SESSION_EXPIRES_AT = 0;

const SESSION_PREFIX = 'connect_session:';
const STATE_PREFIX = 'connect_state:';
/** KV marker for an account in its deletion grace period; the D1 account row is the durable truth. */
const PENDING_PREFIX = 'account_pending:';
const SESSION_ID = /^[A-Za-z0-9_-]{16,128}$/;
const STATE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const encoder = new TextEncoder();

/** The Google redirect carries this; it is not a session. */
interface ConnectStatePayload {
  /** Names `connect_state:<id>` in `OAUTH_KV`; the first callback consumes it. */
  id: string;
  /** Sent to Google; the ID token must echo it. */
  nonce: string;
  exp: number;
}

/**
 * The one-use record behind a signed state. It holds where to land and the hash
 * of the browser nonce, never the nonce itself.
 */
interface ConnectStateRecord {
  returnTo: string | null;
  nonceHash: string;
  /** Unix seconds. KV also expires the entry; this is the value a reader checks. */
  expiresAt: number;
}

interface ConnectSessionRecord {
  accountId: number;
  /** Unix seconds. KV also expires the entry; this is the value a reader checks. It moves forward as the session is used. */
  expiresAt: number;
  /** Unix seconds of the sign-in. Never changes: the cap is measured from here. Absent on a record written before sliding. */
  signedInAt?: number;
  /** True only for a session created while the account is in its deletion grace period (issue #324). */
  pending?: true;
}

/**
 * A fresh signed state, its Google nonce, and the nonce the browser must send
 * back. The record is one-use: D1 is its ledger and the first matching callback
 * consumes it with one conditional delete, so a second callback carrying the
 * same state finds nothing.
 */
export async function createConnectState(
  stores: SessionStores,
  secret: string,
  returnTo: string | null = null,
): Promise<{ state: string; nonce: string; browserNonce: string }> {
  const id = randomToken(32);
  const nonce = randomToken(16);
  const browserNonce = randomToken(32);
  const now = Math.floor(Date.now() / 1000);
  const record: ConnectStateRecord = {
    returnTo,
    nonceHash: encodeBase64url(await hashTokenBytes(browserNonce)),
    expiresAt: now + CONNECT_STATE_TTL_SECONDS,
  };
  const hash = await idHash(id);

  // The one-use record's ledger is D1, where consuming it is one conditional DELETE ... RETURNING. KV gets a copy
  // for the fast read; a KV write that fails leaves the state in D1, while a D1 write that fails cannot be made
  // one-use, so the sign-in is told to try again rather than handed a state that cannot be consumed atomically.
  try {
    await stores.db.batch([
      stores.db.prepare('DELETE FROM connect_states WHERE expires_at <= ?').bind(now),
      stores.db
        .prepare('INSERT INTO connect_states (id_hash, return_to, nonce_hash, expires_at) VALUES (?, ?, ?, ?)')
        .bind(hash, record.returnTo, record.nonceHash, record.expiresAt),
    ]);
  } catch (dbError) {
    throw new SessionStoreUnavailable('D1 could not store the sign-in state', { cause: dbError });
  }
  try {
    await stores.kv.put(`${STATE_PREFIX}${id}`, JSON.stringify(record), { expirationTtl: CONNECT_STATE_TTL_SECONDS });
  } catch (kvError) {
    console.error('connect: could not store the sign-in state copy in KV; D1 holds it', kvError);
  }

  const state = await signValue(secret, 'connect_session', {
    id,
    nonce,
    exp: record.expiresAt,
  } satisfies ConnectStatePayload);
  return { state, nonce, browserNonce };
}

/** The id and Google nonce a signed state carries, or null for anything that is not ours. */
export async function verifyConnectState(secret: string, value: string): Promise<{ id: string; nonce: string } | null> {
  const payload = await verifyValue<ConnectStatePayload>(secret, 'connect_session', value);
  if (payload === null) return null;
  if (typeof payload.id !== 'string' || !STATE_ID.test(payload.id)) return null;
  if (typeof payload.nonce !== 'string' || payload.nonce.length === 0) return null;
  return { id: payload.id, nonce: payload.nonce };
}

/**
 * Take the state's one-use record, judged before it is consumed. A missing, expired or malformed record and a
 * missing or foreign browser nonce are all null without removing anything, so a wrong cookie cannot burn a
 * valid state. Consumption is one conditional atomic DELETE in D1 matching the nonce hash and expiry, so two
 * callbacks racing with the right cookie cannot both take it.
 */
export async function consumeConnectState(
  stores: SessionStores,
  id: string,
  browserNonce: string | null,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ returnTo: string | null } | null> {
  if (browserNonce === null) return null;
  const key = `${STATE_PREFIX}${id}`;
  const hash = await idHash(id);

  let record: StateRecord | null = null;
  try {
    const raw = await stores.kv.get(key);
    if (raw !== null) record = parseStateRecord(raw);
  } catch (kvError) {
    console.error('connect: could not read the sign-in state from KV, asking D1', kvError);
  }
  if (record === null) record = await readStateFromD1(stores.db, hash, nowSeconds);
  if (record === null || record.expiresAt <= nowSeconds) return null;

  let expected: Uint8Array;
  try {
    expected = decodeBase64url(record.nonceHash);
  } catch {
    return null;
  }
  const actual = await hashTokenBytes(browserNonce);
  if (expected.byteLength !== actual.byteLength) return null;
  if (!crypto.subtle.timingSafeEqual(expected, actual)) return null;

  const consumed = await consumeStateInD1(stores.db, hash, record.nonceHash, nowSeconds);
  if (consumed === null) return null;
  // KV holds a copy; D1 owns the one use. A failed KV delete leaves a dead copy, never a second use.
  try {
    await stores.kv.delete(key);
  } catch (kvError) {
    console.error('connect: could not delete the consumed sign-in state copy from KV', kvError);
  }
  return consumed;
}

/** The record a state carries, as KV holds it or D1 returns it. Expiry is checked by the caller. */
interface StateRecord {
  returnTo: string | null;
  nonceHash: string;
  expiresAt: number;
}

function parseStateRecord(raw: string): StateRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  if (record.returnTo !== null && typeof record.returnTo !== 'string') return null;
  if (typeof record.nonceHash !== 'string' || record.nonceHash.length === 0) return null;
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) return null;
  return { returnTo: record.returnTo, nonceHash: record.nonceHash, expiresAt: record.expiresAt };
}

/** Read a state's record from D1, or null when it is absent or already expired. D1 not answering is unavailable. */
async function readStateFromD1(db: D1Database, hash: string, nowSeconds: number): Promise<StateRecord | null> {
  let row: { return_to: string | null; nonce_hash: string; expires_at: number } | undefined;
  try {
    const result = await db
      .prepare('SELECT return_to, nonce_hash, expires_at FROM connect_states WHERE id_hash = ?')
      .bind(hash)
      .all<{ return_to: string | null; nonce_hash: string; expires_at: number }>();
    row = result.results[0];
  } catch (dbError) {
    throw new SessionStoreUnavailable('KV had no sign-in state and D1 could not be asked', { cause: dbError });
  }
  if (row === undefined) return null;
  if (row.expires_at <= nowSeconds) {
    // An expired state is no use to anyone; removing it is housekeeping, so a failure to do so is not the caller's.
    await db
      .prepare('DELETE FROM connect_states WHERE id_hash = ?')
      .bind(hash)
      .run()
      .catch(() => undefined);
    return null;
  }
  if (row.return_to !== null && typeof row.return_to !== 'string') return null;
  if (typeof row.nonce_hash !== 'string' || row.nonce_hash.length === 0) return null;
  if (typeof row.expires_at !== 'number' || !Number.isFinite(row.expires_at)) return null;
  return { returnTo: row.return_to, nonceHash: row.nonce_hash, expiresAt: row.expires_at };
}

/**
 * Take the state out of D1 in one conditional statement: it removes the row only when the hash and expiry are
 * the ones the caller just verified, and returns whether it does, so a replay or a foreign cookie removes nothing.
 */
async function consumeStateInD1(
  db: D1Database,
  hash: string,
  nonceHash: string,
  nowSeconds: number,
): Promise<{ returnTo: string | null } | null> {
  let row: { return_to: string | null } | undefined;
  try {
    const result = await db
      .prepare('DELETE FROM connect_states WHERE id_hash = ? AND nonce_hash = ? AND expires_at > ? RETURNING return_to')
      .bind(hash, nonceHash, nowSeconds)
      .all<{ return_to: string | null }>();
    row = result.results[0];
  } catch (dbError) {
    throw new SessionStoreUnavailable('D1 could not consume the sign-in state', { cause: dbError });
  }
  if (row === undefined) return null;
  if (row.return_to !== null && typeof row.return_to !== 'string') return null;
  return { returnTo: row.return_to };
}

/**
 * The cookie the sign-in sets so only the browser that minted the state can
 * complete it. Host-only and scoped to `/connect`: the key endpoints never see
 * it, and no sibling origin receives it.
 */
export function connectNonceCookie(value: string): string {
  return `${CONNECT_NONCE_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/connect; Max-Age=${CONNECT_STATE_TTL_SECONDS}`;
}

/** The browser nonce this request carries, or null. Its hash, never the value, is in the state record. */
export function connectNonce(request: Request): string | null {
  return readCookie(request.headers.get('cookie'), CONNECT_NONCE_COOKIE);
}

/**
 * A fresh opaque session id, stored with the account it names for thirty days, renewed as it is used up to a year.
 * The D1 row is the durable copy and KV the fast one; either alone is enough to sign someone in, so a refusal from one
 * is logged and the other carries the session. Only when both refuse is there no session to hand out.
 */
export async function createConnectSession(stores: SessionStores, accountId: number, pending = false): Promise<string> {
  const id = encodeBase64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Math.floor(Date.now() / 1000);
  const record: ConnectSessionRecord = {
    accountId,
    expiresAt: now + CONNECT_SESSION_IDLE_SECONDS,
    signedInAt: now,
    ...(pending ? { pending: true as const } : {}),
  };
  const hash = await idHash(id);

  const inD1 = await writeSessionToD1(stores.db, hash, record, true);
  const inKv = await writeSessionToKv(stores.kv, id, record, now, inD1);
  if (!inD1 && !inKv) throw new SessionStoreUnavailable('Neither KV nor D1 could store the session');
  return id;
}

/**
 * The account a live session id names, or null. A malformed, unknown or expired id is null: a sign-out, as before. A
 * store that cannot answer is not: KV is read first, a miss or an error asks D1, and only when D1 cannot answer either
 * is `SessionStoreUnavailable` thrown, so an outage reads as "try again" and never as a sign-out.
 */
export async function connectSessionAccountId(stores: SessionStores, sessionId: string): Promise<number | null> {
  if (!SESSION_ID.test(sessionId)) return null;
  const now = Math.floor(Date.now() / 1000);

  let record: LiveSession | null = null;
  try {
    const raw = await stores.kv.get(`${SESSION_PREFIX}${sessionId}`);
    if (raw !== null) record = parseSessionRecord(raw);
  } catch (kvError) {
    console.error('connect: could not read the session from KV, asking D1', kvError);
  }

  const hash = await idHash(sessionId);
  let rebuilt = false;
  if (record === null) {
    record = await readSessionFromD1(stores.db, hash, now);
    if (record === null) return null;
    rebuilt = true;
  }
  if (record.expiresAt <= now) return null;

  // A pending account accepts only a session opened after the request. The D1 account row is the truth; the KV marker
  // answers when D1 cannot, so a stale pre-request copy cannot validate in either healthy case (issue #324).
  if ((await accountIsPending(stores, record.accountId)) && !record.pending) return null;

  const live = await renewConnectSession(stores, sessionId, hash, record, now, rebuilt);
  if (!live) return null;
  return record.accountId;
}

interface LiveSession {
  accountId: number;
  expiresAt: number;
  /** Absent on a record written before sliding, which therefore cannot renew and has no D1 row. */
  signedInAt: number | null;
  /** True only for a session created during the account's deletion grace period. */
  pending: boolean;
}

function parseSessionRecord(raw: string): LiveSession | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  if (typeof record.accountId !== 'number' || !Number.isSafeInteger(record.accountId) || record.accountId < 1) {
    return null;
  }
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) return null;
  const signedInAt =
    typeof record.signedInAt === 'number' && Number.isFinite(record.signedInAt) ? record.signedInAt : null;
  return {
    accountId: record.accountId,
    expiresAt: record.expiresAt,
    signedInAt,
    pending: record.pending === true,
  };
}

/** The D1 row for a session, or null when there is none or it has ended. D1 not answering is `SessionStoreUnavailable`. */
async function readSessionFromD1(db: D1Database, hash: string, now: number): Promise<LiveSession | null> {
  let row: { account_id: number; signed_in_at: number; expires_at: number; pending: number } | null;
  try {
    row = await db
      .prepare('SELECT account_id, signed_in_at, expires_at, pending FROM connect_sessions WHERE id_hash = ?')
      .bind(hash)
      .first<{ account_id: number; signed_in_at: number; expires_at: number; pending: number }>();
  } catch (dbError) {
    throw new SessionStoreUnavailable('KV had no session and D1 could not be asked', { cause: dbError });
  }
  if (row === null) return null;
  if (row.expires_at <= now) {
    // An ended row is of no use to anyone; removing it is housekeeping, so a failure to do so is not the caller's.
    // A revocation tombstone is kept: an in-flight renewal checks for it, and the sweep retires it at the year cap.
    if (row.expires_at !== REVOKED_SESSION_EXPIRES_AT) {
      await db
        .prepare('DELETE FROM connect_sessions WHERE id_hash = ? AND expires_at > ?')
        .bind(hash, REVOKED_SESSION_EXPIRES_AT)
        .run()
        .catch(() => undefined);
    }
    return null;
  }
  return {
    accountId: row.account_id,
    expiresAt: row.expires_at,
    signedInAt: row.signed_in_at,
    pending: row.pending === 1,
  };
}

/** Whether the account is inside its deletion grace period. D1 is authoritative; the KV marker answers if D1 fails. */
async function accountIsPending(stores: SessionStores, accountId: number): Promise<boolean> {
  try {
    const row = await stores.db
      .prepare('SELECT deletion_requested_at FROM accounts WHERE id = ?')
      .bind(accountId)
      .first<{ deletion_requested_at: number | null }>();
    return row !== null && row.deletion_requested_at !== null;
  } catch (dbError) {
    console.error('connect: could not read the account deletion state from D1, checking the KV marker', dbError);
    try {
      return (await stores.kv.get(`${PENDING_PREFIX}${accountId}`)) !== null;
    } catch (kvError) {
      console.error('connect: could not read the deletion marker from KV either', kvError);
      return false;
    }
  }
}

/**
 * Insert or move a session's D1 row, and drop any row that has ended while the statement is going out. True when the
 * row is written; false (logged) when D1 refused, which the caller survives as long as KV holds the session.
 */
async function writeSessionToD1(
  db: D1Database,
  hash: string,
  record: ConnectSessionRecord,
  sweep: boolean,
): Promise<boolean> {
  try {
    const upsert = db
      .prepare(
        `INSERT INTO connect_sessions (id_hash, account_id, signed_in_at, expires_at, pending) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id_hash) DO UPDATE SET expires_at = excluded.expires_at, pending = excluded.pending`,
      )
      .bind(hash, record.accountId, record.signedInAt ?? record.expiresAt, record.expiresAt, record.pending ? 1 : 0);
    if (sweep) {
      const now = Math.floor(Date.now() / 1000);
      await db.batch([
        db
          .prepare(
            `DELETE FROM connect_sessions
             WHERE (expires_at <= ? AND expires_at > ?)
                OR (expires_at = ? AND signed_in_at <= ?)`,
          )
          .bind(now, REVOKED_SESSION_EXPIRES_AT, REVOKED_SESSION_EXPIRES_AT, now - CONNECT_SESSION_MAX_SECONDS),
        upsert,
      ]);
    } else {
      await upsert.run();
    }
    return true;
  } catch (dbError) {
    console.error('connect: could not write the session to D1', dbError);
    return false;
  }
}

/**
 * Put a session's KV copy. The copy lives a day when D1 holds the real end, and the whole remaining time when it does
 * not, so a failed D1 write never leaves a session whose only copy is about to lapse. True when KV took it.
 */
async function writeSessionToKv(
  kv: KVNamespace,
  sessionId: string,
  record: ConnectSessionRecord,
  now: number,
  durableInD1: boolean,
): Promise<boolean> {
  const remaining = record.expiresAt - now;
  const ttl = Math.max(
    KV_MIN_TTL_SECONDS,
    durableInD1 ? Math.min(CONNECT_SESSION_KV_COPY_SECONDS, remaining) : remaining,
  );
  try {
    await kv.put(`${SESSION_PREFIX}${sessionId}`, JSON.stringify(record), { expirationTtl: ttl });
    return true;
  } catch (kvError) {
    console.error('connect: could not write the session to KV', kvError);
    return false;
  }
}

/**
 * Take a renewed session out to D1 with a conditional upsert that cannot recreate a signed-out row. `written`
 * when the row went in (a live row was updated, or a legacy KV-only session got its row), `gone` when a conflict
 * found a revocation tombstone or an ended row (sign-out won; the caller must not write KV), and `unavailable`
 * when D1 refused.
 */
async function renewSessionInD1(
  db: D1Database,
  hash: string,
  record: ConnectSessionRecord,
  now: number,
): Promise<'written' | 'gone' | 'unavailable'> {
  try {
    const result = await db
      .prepare(
        `INSERT INTO connect_sessions (id_hash, account_id, signed_in_at, expires_at, pending) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id_hash) DO UPDATE SET expires_at = excluded.expires_at, pending = excluded.pending
         WHERE connect_sessions.expires_at > ?
         RETURNING id_hash`,
      )
      .bind(
        hash,
        record.accountId,
        record.signedInAt ?? record.expiresAt,
        record.expiresAt,
        record.pending ? 1 : 0,
        now,
      )
      .all<{ id_hash: string }>();
    return result.results.length > 0 ? 'written' : 'gone';
  } catch (dbError) {
    console.error('connect: could not renew the session in D1', dbError);
    return 'unavailable';
  }
}

/** Whether the session's D1 row is still live; false after a sign-out tombstone, null when D1 could not be asked. */
async function sessionRowIsLive(db: D1Database, hash: string, now: number): Promise<boolean | null> {
  try {
    const row = await db
      .prepare('SELECT expires_at FROM connect_sessions WHERE id_hash = ?')
      .bind(hash)
      .first<{ expires_at: number }>();
    return row !== null && row.expires_at > now;
  } catch (dbError) {
    console.error('connect: could not confirm the session row before rebuilding its KV copy', dbError);
    return null;
  }
}

/**
 * Drop a KV copy this validation just wrote when a sign-out landed in between: the D1 tombstone is the signal.
 * True when the row is revoked, so the caller refuses the session instead of trusting the copy. A D1 that cannot
 * answer is not revoked here; the renewal path has already handled D1 refusal as it did before.
 */
async function deleteKvCopyIfRevoked(stores: SessionStores, sessionId: string, hash: string): Promise<boolean> {
  let row: { expires_at: number } | null;
  try {
    row = await stores.db
      .prepare('SELECT expires_at FROM connect_sessions WHERE id_hash = ?')
      .bind(hash)
      .first<{ expires_at: number }>();
  } catch (dbError) {
    console.error('connect: could not confirm the session row after writing its KV copy', dbError);
    return false;
  }
  if (row === null || row.expires_at !== REVOKED_SESSION_EXPIRES_AT) return false;
  try {
    await stores.kv.delete(`${SESSION_PREFIX}${sessionId}`);
  } catch (kvError) {
    console.error('connect: could not delete a revoked session copy from KV', kvError);
  }
  return true;
}

/**
 * Slide a live session's end forward, never past `MAX` from sign-in, and put back a KV copy that lapsed when the
 * record came from D1 (`rebuild`). Only a session that is live is renewed (the caller has already refused a lapsed
 * one), a record with no sign-in time is left to run out as it was written, and a move of less than `RENEW_STEP` is
 * skipped so a poll is not a write. A sign-out that raced this validation leaves a tombstone, so the D1 write does
 * nothing and no KV copy is written; and every KV write is confirmed against D1 after it lands, deleting the copy
 * if a sign-out tombstoned the row in the meantime. The caller then treats the session as ended. When D1 refuses,
 * KV keeps the whole renewed window so the session cannot lapse early, and the next request tries again. The D1
 * write is an upsert, so a session written before the fallback existed gets its row the first time it is renewed.
 */
async function renewConnectSession(
  stores: SessionStores,
  sessionId: string,
  hash: string,
  live: LiveSession,
  now: number,
  rebuild: boolean,
): Promise<boolean> {
  const writeKvCopy = async (record: ConnectSessionRecord, durableInD1: boolean): Promise<boolean> => {
    const wrote = await writeSessionToKv(stores.kv, sessionId, record, now, durableInD1);
    if (!wrote) return true;
    return !(await deleteKvCopyIfRevoked(stores, sessionId, hash));
  };

  const rebuildKvCopy = async (): Promise<boolean> => {
    const rowLive = await sessionRowIsLive(stores.db, hash, now);
    if (rowLive !== true) return rowLive === null;
    const copy: ConnectSessionRecord = { accountId: live.accountId, expiresAt: live.expiresAt };
    if (live.signedInAt !== null) copy.signedInAt = live.signedInAt;
    if (live.pending) copy.pending = true;
    return writeKvCopy(copy, true);
  };

  if (live.signedInAt === null) return rebuild ? rebuildKvCopy() : true;
  const renewed = Math.min(now + CONNECT_SESSION_IDLE_SECONDS, live.signedInAt + CONNECT_SESSION_MAX_SECONDS);
  if (renewed - live.expiresAt < CONNECT_SESSION_RENEW_STEP_SECONDS) return rebuild ? rebuildKvCopy() : true;
  const record: ConnectSessionRecord = { accountId: live.accountId, expiresAt: renewed, signedInAt: live.signedInAt };
  if (live.pending) record.pending = true;
  const outcome = await renewSessionInD1(stores.db, hash, record, now);
  if (outcome === 'gone') return false;
  return writeKvCopy(record, outcome === 'written');
}

/**
 * End a session: replace its D1 row with a revocation tombstone and delete its KV copy, so the id stops naming an
 * account at once instead of when its idle window or its year runs out, and a renewal already in flight cannot put
 * the session back. A malformed or unknown id is a no-op, never an error: signing out twice, or with a cookie that
 * already lapsed, is the same successful outcome. Both stores are attempted, and if either fails this throws, because
 * a session one store still holds is not ended and the sign-out route must say so.
 */
export async function endConnectSession(stores: SessionStores, sessionId: string): Promise<void> {
  if (!SESSION_ID.test(sessionId)) return;
  const hash = await idHash(sessionId);
  const now = Math.floor(Date.now() / 1000);
  const errors: unknown[] = [];

  // Find who the session names so its D1 row can become a tombstone even when the session lived only in KV.
  let owner: { accountId: number; signedInAt: number } | null = null;
  try {
    const row = await stores.db
      .prepare('SELECT account_id, signed_in_at FROM connect_sessions WHERE id_hash = ?')
      .bind(hash)
      .first<{ account_id: number; signed_in_at: number }>();
    if (row !== null) owner = { accountId: row.account_id, signedInAt: row.signed_in_at };
  } catch (dbError) {
    console.error('connect: could not read the session owner from D1 while ending it', dbError);
    errors.push(dbError);
  }

  if (owner === null && errors.length === 0) {
    try {
      const raw = await stores.kv.get(`${SESSION_PREFIX}${sessionId}`);
      const record = raw === null ? null : parseSessionRecord(raw);
      if (record !== null) owner = { accountId: record.accountId, signedInAt: record.signedInAt ?? now };
    } catch (kvError) {
      console.error('connect: could not read the session from KV while ending it', kvError);
      errors.push(kvError);
    }
  }

  if (owner !== null) {
    try {
      // REPLACE, not INSERT ... ON CONFLICT: the tombstone must overwrite a live row and is never the renewal
      // statement a concurrent validation is paused on.
      await stores.db
        .prepare(
          'REPLACE INTO connect_sessions (id_hash, account_id, signed_in_at, expires_at, pending) VALUES (?, ?, ?, ?, 0)',
        )
        .bind(hash, owner.accountId, owner.signedInAt, REVOKED_SESSION_EXPIRES_AT)
        .run();
    } catch (dbError) {
      console.error('connect: could not revoke the session in D1', dbError);
      errors.push(dbError);
    }
  }

  try {
    await stores.kv.delete(`${SESSION_PREFIX}${sessionId}`);
  } catch (kvError) {
    console.error('connect: could not delete the session from KV', kvError);
    errors.push(kvError);
  }

  if (errors.length > 0) {
    throw new SessionStoreUnavailable('The session could not be ended in every store', { cause: errors[0] });
  }
}

/**
 * End every browser session for one account on every device: delete all its `connect_sessions` rows and every
 * matching `connect_session:<id>` KV record, then leave the account's pending KV marker. A failure from either store
 * throws `SessionStoreUnavailable`, so the caller knows the revocation did not finish and can retry (issue #324).
 *
 * KV is listed and each record is read to match its account, because the key is the opaque session id and not the
 * account. The pending check in `connectSessionAccountId` is what refuses a pre-request session even if a stale copy
 * outlived this delete.
 */
export async function endAccountSessions(stores: SessionStores, accountId: number): Promise<void> {
  try {
    await stores.db.prepare('DELETE FROM connect_sessions WHERE account_id = ?').bind(accountId).run();
  } catch (dbError) {
    throw new SessionStoreUnavailable('Could not delete the account sessions from D1', { cause: dbError });
  }

  try {
    const names: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const listed = await stores.kv.list({ prefix: SESSION_PREFIX, cursor });
      for (const key of listed.keys) names.push(key.name);
      if (listed.list_complete) break;
      cursor = listed.cursor;
      if (cursor === undefined) break;
    }
    for (const name of names) {
      const raw = await stores.kv.get(name);
      if (raw === null) continue;
      const record = parseSessionRecord(raw);
      if (record !== null && record.accountId === accountId) await stores.kv.delete(name);
    }
    await stores.kv.put(`${PENDING_PREFIX}${accountId}`, '1');
  } catch (kvError) {
    throw new SessionStoreUnavailable('Could not end the account sessions in KV', { cause: kvError });
  }
}

/** Remove the pending KV marker after a cancel or a completed purge. */
export async function clearAccountPending(stores: SessionStores, accountId: number): Promise<void> {
  try {
    await stores.kv.delete(`${PENDING_PREFIX}${accountId}`);
  } catch (kvError) {
    throw new SessionStoreUnavailable('Could not clear the account deletion marker', { cause: kvError });
  }
}

/**
 * The cookie must reach the MCP origin, where the key endpoints live. In
 * production that is a sibling hostname (`auth.syn-forge.com` and
 * `zotero-mcp.syn-forge.com`), so it is scoped to the registrable domain; a
 * host-only cookie set by the authorization Worker would never be sent there.
 * Local development leaves `Domain` unset on purpose: cookies ignore the port,
 * so `127.0.0.1:8788` and `127.0.0.1:8787` already share one jar, and browsers
 * reject an explicit domain for an IP literal.
 */
export function sessionCookie(issuer: string, value: string): string {
  return `${CONNECT_SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${CONNECT_SESSION_MAX_SECONDS}${cookieDomain(issuer)}`;
}

function randomToken(bytes: number): string {
  return encodeBase64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** What the D1 rows are keyed by, so a copy of the database holds no id a browser could present. */
async function idHash(id: string): Promise<string> {
  return encodeBase64url(await hashTokenBytes(id));
}

async function hashTokenBytes(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

function cookieDomain(issuer: string): string {
  const { hostname } = new URL(issuer);
  return hostname === 'syn-forge.com' || hostname.endsWith('.syn-forge.com') ? '; Domain=syn-forge.com' : '';
}

function readCookie(header: string | null, name: string): string | null {
  if (header === null || header === '') return null;
  for (const part of header.split(';')) {
    const equals = part.indexOf('=');
    if (equals === -1) continue;
    if (part.slice(0, equals).trim() !== name) continue;
    const value = part.slice(equals + 1).trim();
    return value === '' ? null : value;
  }
  return null;
}
