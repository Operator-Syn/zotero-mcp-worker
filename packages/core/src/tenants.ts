/**
 * D1 repository for tenancy: accounts, tenants, the encrypted Zotero
 * credential and the daily usage counter.
 *
 * Every statement is a constant with `?` placeholders; values only ever arrive
 * through `bind()`. `SQL` is exported so the injection test can read the exact
 * strings this module sends, rather than a paraphrase of them.
 *
 * The credential row stores the ciphertext, its IV and the key version exactly
 * as `crypto.encryptKey` returns them, and the tenant id is the row's own
 * column — a credential is bound to that tenant through AES-GCM additional
 * authenticated data, so it cannot be moved to another tenant's row and still
 * open.
 */

export type TenantStatus = 'active' | 'read_only' | 'suspended';

export interface Account {
  id: number;
  authIssuer: string;
  authSubject: string;
  createdAt: string;
}

export interface Tenant {
  id: string;
  accountId: number;
  status: TenantStatus;
  writesOptIn: boolean;
  createdAt: string;
  /** Epoch ms when the donation boost ends; null = never boosted. See `effectiveLimits`. */
  boostUntil: number | null;
}

export interface Credential {
  tenantId: string;
  zoteroUserId: string;
  ciphertext: string;
  iv: string;
  keyVersion: number;
  lastValidatedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreateAccountInput {
  authIssuer: string;
  authSubject: string;
  createdAt?: string;
}

export interface CreateTenantInput {
  id: string;
  accountId: number;
  status?: TenantStatus;
  writesOptIn?: boolean;
  createdAt?: string;
}

export interface CreateCredentialInput {
  tenantId: string;
  zoteroUserId: string;
  ciphertext: string;
  iv: string;
  keyVersion: number;
  lastValidatedAt?: string | null;
  createdAt?: string;
}

/** An opaque request credential for one tenant. Only its hash is stored. */
export interface TenantToken {
  tokenHash: string;
  tenantId: string;
  createdAt: string;
}

/** The most self-service access tokens one tenant may hold at once. */
export const ACCESS_TOKEN_LIMIT = 5;
/** `last_used_at` moves at most this often, so a busy token is one write an hour and not one per request. */
export const ACCESS_TOKEN_USED_STEP_MS = 60 * 60 * 1000;

/** A self-service token as the dashboard lists it. Never carries the token or its hash. */
export interface AccessToken {
  id: string;
  label: string;
  createdAt: string;
  /** Epoch milliseconds of the last use, to within `ACCESS_TOKEN_USED_STEP_MS`; null when never used. */
  lastUsedAt: number | null;
}

export interface CreateAccessTokenInput {
  tenantId: string;
  /** SHA-256 of the bearer token, lowercase hex. Never the token itself. */
  tokenHash: string;
  id: string;
  label: string;
  createdAt?: string;
}

export interface CreateTenantTokenInput {
  tenantId: string;
  /** SHA-256 of the bearer token, lowercase hex. Never the token itself. */
  tokenHash: string;
  createdAt?: string;
}

/**
 * The usage day boundary, in minutes east of UTC. Zero means the counter rolls
 * over at 00:00 UTC. This constant is the only place the boundary is decided;
 * `usageDay()` is the only place a date becomes a counter key, and
 * `usageReset()` derives the reset instant from that same key.
 */
export const USAGE_DAY_OFFSET_MINUTES = 0;

/**
 * The `usage_daily.day` key for an instant: `YYYY-MM-DD` at the configured
 * boundary. The optional offset lets a test prove a boundary other than UTC
 * without editing the constant; production omits it and uses the default.
 */
export function usageDay(now: Date = new Date(), offsetMinutes: number = USAGE_DAY_OFFSET_MINUTES): string {
  if (Number.isNaN(now.getTime())) throw new Error('usageDay: invalid date');
  return new Date(now.getTime() + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

/**
 * The instant the current counter day ends: the next day boundary after `now`.
 * Derived from `usageDay()` and the same offset constant, so moving the
 * boundary moves the reset instant with it. Never `now + 24h`, which drifts
 * and is not a day boundary at all.
 */
export function usageReset(now: Date = new Date(), offsetMinutes: number = USAGE_DAY_OFFSET_MINUTES): Date {
  const [year, month, day] = usageDay(now, offsetMinutes).split('-').map(Number);
  if (year === undefined || month === undefined || day === undefined) {
    throw new Error('usageReset: usageDay returned an unreadable key');
  }
  return new Date(Date.UTC(year, month - 1, day + 1) - offsetMinutes * 60_000);
}

/**
 * The kinds of metered work. A read — and every admitted tool call that is not
 * a render — costs one read-equivalent. A render costs
 * `USAGE_RENDER_WEIGHT`, because the renderer is single-flight on one host and
 * is the scarce resource, not the Zotero API calls.
 */
export type UsageKind = 'read' | 'render';

export const USAGE_READ_WEIGHT = 1;
/** 10,000 read-equivalents / 500 renders per day. */
export const USAGE_RENDER_WEIGHT = 20;
/** The per-tenant daily budget, in read-equivalents: 10,000 reads or 500 renders. */
export const USAGE_DAILY_CAP = 10_000;

/** What one unit of each kind costs, in read-equivalents. */
export const USAGE_WEIGHTS = {
  read: USAGE_READ_WEIGHT,
  render: USAGE_RENDER_WEIGHT,
} as const satisfies Record<UsageKind, number>;

/**
 * The burst a tenant may spend at once, in read-equivalents, and the rate its
 * bucket refills at. 120 at 1 per second is 60 read-equivalents a minute
 * sustained: an assistant making a handful of calls per turn never meets it,
 * and a loop that would spend a day's allowance in a minute is stopped within
 * seconds instead.
 *
 * A render is charged its own weight of 20, so its burst is six and its
 * sustained ceiling three a minute. That is deliberate — the renderer is
 * single-flight, so a tenant that renders in a loop must be paced harder than
 * one that reads.
 *
 * These are the shape of the bucket, not a tier policy: `consumeRate` takes its
 * pair as arguments, so a paid tier or a route-specific limit is a caller's
 * choice later rather than a migration.
 */
export const RATE_BURST = 120;
export const RATE_REFILL_PER_SECOND = 1;

/**
 * What a donation does to every limit: each is multiplied by this, and nothing
 * else carries the number. The 20,000 and the 240 are derived, never written
 * twice — a second literal is a second promise waiting to disagree with the
 * first.
 */
export const BOOST_MULTIPLIER = 2;

/** How long one donation boosts for, counted from the donation (rolling, not the calendar month). */
export const BOOST_DURATION_DAYS = 30;
const BOOST_DURATION_MS = BOOST_DURATION_DAYS * 24 * 60 * 60 * 1000;

/** The numbers admission checks a tenant against: the daily cap and the pacing bucket. */
export interface UsageLimits {
  dailyCap: number;
  rateBurst: number;
  rateRefillPerSecond: number;
}

export const BASE_LIMITS: UsageLimits = {
  dailyCap: USAGE_DAILY_CAP,
  rateBurst: RATE_BURST,
  rateRefillPerSecond: RATE_REFILL_PER_SECOND,
};

/**
 * The limits for a tenant at `now`. Boosted only while the clock is strictly
 * before `boostUntil`: at exactly that instant the boost is over. Pure — the
 * clock is the caller's, like every function in this package.
 */
export function effectiveLimits(boostUntil: number | null, now: Date): UsageLimits {
  if (boostUntil === null || !(now.getTime() < boostUntil)) return BASE_LIMITS;
  return {
    dailyCap: BASE_LIMITS.dailyCap * BOOST_MULTIPLIER,
    rateBurst: BASE_LIMITS.rateBurst * BOOST_MULTIPLIER,
    rateRefillPerSecond: BASE_LIMITS.rateRefillPerSecond * BOOST_MULTIPLIER,
  };
}

/**
 * The `usage_daily.day` key for one kind. Reads keep the plain day key the
 * schema always wrote; every other kind suffixes the same day with `:<kind>`.
 * The rows are not separate budgets: they are the breakdown of one daily pool
 * (see `consumeUsage`), sharing the table's existing `(tenant_id, day)` primary
 * key without a migration. Both roll at the same boundary because the date
 * prefix is still `usageDay()`.
 */
export function usageCounterKey(now: Date, kind: UsageKind, offsetMinutes: number = USAGE_DAY_OFFSET_MINUTES): string {
  const day = usageDay(now, offsetMinutes);
  return kind === 'read' ? day : `${day}:${kind}`;
}

export interface UsageAllowed {
  allowed: true;
  kind: UsageKind;
  /**
   * The pool after this charge, in read-equivalents: both rows for the day added
   * together, not this charge's own row. Never above `limit`.
   *
   * A refusal happens when the pool cannot take the charge's weight, so at a
   * refusal the pool sits in `(limit - weight, limit]` — exactly `limit` for a
   * read, up to 19 short of it for a render at the base cap. The share rounds to
   * 100%; the invariant to code a threshold against is `remaining < weight`, not
   * `used === limit`, which a render refusal would never satisfy.
   */
  used: number;
  /** The per-tenant daily cap, in read-equivalents. */
  limit: number;
  /** ISO instant of the next day boundary, when this counter resets to zero. */
  resetAt: string;
}

export interface UsageRefused {
  allowed: false;
  kind: UsageKind;
  /** What the refused request would have cost, in read-equivalents. */
  weight: number;
  limit: number;
  resetAt: string;
  /** Whole seconds until `resetAt`; the `Retry-After` value. */
  retryAfterSeconds: number;
}

export type UsageDecision = UsageAllowed | UsageRefused;

/**
 * What one request asks to charge: a single kind, or the batch of kinds its
 * `tools/call` entries will dispatch. A batch is priced as one weight — the sum
 * of its entries' `USAGE_WEIGHTS` — and taken in one statement, so a refusal
 * moves nothing: no entry of a refused batch is charged.
 */
export type UsageRequest = UsageKind | readonly UsageKind[];

interface BatchPrice {
  /** Read-equivalents charged to the plain day row. */
  read: number;
  /** Read-equivalents charged to the `<day>:render` row. */
  render: number;
  /** The whole request, `read + render`: what the guards compare against the cap or bucket. */
  total: number;
  /** The kind a decision reports: `render` when the batch contains one, else `read`. */
  kind: UsageKind;
}

function priceBatch(request: UsageRequest): BatchPrice {
  const kinds = typeof request === 'string' ? [request] : request;
  if (kinds.length === 0) throw new Error('usage charge: a batch must carry at least one entry');
  let read = 0;
  let render = 0;
  for (const kind of kinds) {
    if (kind === 'render') render += USAGE_WEIGHTS.render;
    else if (kind === 'read') read += USAGE_WEIGHTS.read;
    else throw new Error(`usage charge: unsupported kind ${String(kind)}`);
  }
  return { read, render, total: read + render, kind: render > 0 ? 'render' : 'read' };
}

/**
 * Consume one request's daily budget for `tenantId`, from the one pool reads and
 * renders share.
 *
 * Reads are charged to the plain day key and renders to `<day>:render`, so the
 * meter can report the two apart, but the budget is their sum: a tenant may
 * spend 10,000 read-equivalents in any mix of reads and renders, and the 10,001st
 * is refused whichever kind it is. The consequence the API relies on is that
 * `used` is the pool after the charge — never above `limit`, and never a share
 * that says there is room while a charge is being turned away.
 *
 * `request` is one kind or a whole batch. A batch is one weight: the sum of its
 * entries' `USAGE_WEIGHTS`. Its rows are written by the same statement — the
 * read row and the render row when both kinds are present, only the rows with
 * weight when they are not — and the guard compares the pre-charge pool plus
 * that whole weight against the cap. So either every entry of the batch fits and
 * both rows move together, or the statement writes nothing at all: a refusal
 * leaves both rows exactly where they were, and two concurrent requests cannot
 * both take the last unit. A refusal carries the next boundary, never an
 * estimate.
 *
 * `limits` is the caller's: a boosted tenant passes `effectiveLimits(...)`, and
 * the default is the base cap.
 *
 * This is the only cap check. A caller consumes once, where the request is
 * admitted, before a tool runs. The deployment credential path has no tenant
 * and does not call this at all — that is a decision, documented in the Worker.
 */
export async function consumeUsage(
  db: D1Database,
  tenantId: string,
  request: UsageRequest,
  now: Date,
  limits: UsageLimits = BASE_LIMITS,
): Promise<UsageDecision> {
  const price = priceBatch(request);
  const day = usageDay(now);
  const row = await db
    .prepare(SQL.consumeUsage)
    .bind(tenantId, day, price.read, price.total, limits.dailyCap, price.render)
    .first<{ used: number }>();
  const resetAt = usageReset(now).toISOString();
  if (row === null) {
    return {
      allowed: false,
      kind: price.kind,
      weight: price.total,
      limit: limits.dailyCap,
      resetAt,
      retryAfterSeconds: Math.ceil((Date.parse(resetAt) - now.getTime()) / 1000),
    };
  }
  return { allowed: true, kind: price.kind, used: row.used, limit: limits.dailyCap, resetAt };
}

/** What a tenant has spent today, split by kind. See `usageToday`. */
export interface UsageToday {
  /** Reads charged today; each costs `USAGE_READ_WEIGHT` (1), so weight and call count are the same number. */
  readCalls: number;
  /** Render weight charged today, in read-equivalents: `USAGE_RENDER_WEIGHT` (20) per page rendered. */
  renderUnits: number;
}

/**
 * What the tenant has spent today, the two kinds kept apart: the read counter and
 * the render counter for the current usage day. They live under two keys
 * (`<day>` and `<day>:render`, see `usageCounterKey`), and a page costs
 * `USAGE_RENDER_WEIGHT` calls. The two are the breakdown of one budget — their
 * sum is what `consumeUsage` refuses against — because a single total would hide
 * which kind is eating the day.
 *
 * A read of the meter, not a charge: one statement, it never inserts, increments
 * or consumes anything, and a missing row reads as `0`.
 */
export async function usageToday(
  db: D1Database,
  tenantId: string,
  now: Date,
  offsetMinutes: number = USAGE_DAY_OFFSET_MINUTES,
): Promise<UsageToday> {
  const row = await db
    .prepare(SQL.usageToday)
    .bind(tenantId, usageDay(now, offsetMinutes))
    .first<{ reads: number | null; renders: number | null }>();
  return { readCalls: row?.reads ?? 0, renderUnits: row?.renders ?? 0 };
}

export interface RateAllowed {
  allowed: true;
  kind: UsageKind;
  /** What this charge cost, in read-equivalents. */
  weight: number;
  /** The bucket after the charge. */
  tokens: number;
  /** The bucket's capacity, which is also its largest burst. */
  burst: number;
}

export interface RateRefused {
  allowed: false;
  kind: UsageKind;
  /** What the refused request would have cost. */
  weight: number;
  /** The bucket at the instant of the refusal, refilled. */
  tokens: number;
  burst: number;
  /** Whole seconds until `weight` fits again; the `Retry-After` value. */
  retryAfterSeconds: number;
}

export type RateDecision = RateAllowed | RateRefused;

/**
 * Consume one request from `tenantId`'s rate bucket.
 *
 * This is the other half of admission, and a different question from
 * `consumeUsage`: that one asks how much a tenant may spend in a day, this one
 * asks how fast. Without it a tenant can spend the whole day's allowance in a
 * minute and then fail its own renders on `daily_cap` for the rest of the day.
 *
 * `request` is one kind or a whole batch, charged as the sum of its entries'
 * weights, the same way `consumeUsage` prices it. One atomic statement, for the
 * same reason the daily charge is one: the row is topped up by the time since
 * its own `updated_at` and charged only while the resulting balance covers the
 * whole weight, so a refusal leaves the bucket exactly where it was and two
 * concurrent requests cannot both spend the last token. A token bucket rather
 * than a per-minute counter because it holds burst and sustained rate in one
 * row, needs no pruning job, and cannot be defeated by straddling a window
 * boundary.
 *
 * A batch heavier than the whole bucket — more than `burst` read-equivalents —
 * can never fit in one charge; the statement is skipped (so a fresh bucket is
 * not written with a negative balance) and the request is refused in the same
 * shape, having spent nothing. The caller must split a batch that heavy.
 *
 * The clock is the caller's: a module in this package takes what it needs as an
 * argument and never reads the time itself.
 *
 * Call it before `consumeUsage`. A burst stopped here must not already have
 * spent daily budget — spending the budget on refused requests is precisely the
 * starvation this exists to prevent.
 */
export async function consumeRate(
  db: D1Database,
  tenantId: string,
  request: UsageRequest,
  now: Date,
  burst: number = RATE_BURST,
  refillPerSecond: number = RATE_REFILL_PER_SECOND,
): Promise<RateDecision> {
  const price = priceBatch(request);
  const weight = price.total;
  const kind = price.kind;
  if (refillPerSecond <= 0) throw new Error('consumeRate: a bucket that never refills cannot pace anything');

  const charged =
    weight <= burst
      ? await db
          .prepare(SQL.consumeRate)
          .bind(tenantId, burst - weight, now.getTime(), burst, refillPerSecond, weight)
          .first<{ tokens: number }>()
      : null;
  if (charged !== null) return { allowed: true, kind, weight, tokens: charged.tokens, burst };

  // Refused, and the statement above moved nothing: the row still holds the
  // instant its last charge was recorded at. Refilling it here is what turns
  // "no" into a number of seconds instead of an estimate. A batch heavier than
  // the bucket has no row to charge, so the full bucket is the balance it is
  // measured against.
  const stored = await db.prepare(SQL.readRate).bind(tenantId).first<{ tokens: number; updated_at: number }>();
  if (stored === null) {
    if (weight > burst) {
      return {
        allowed: false,
        kind,
        weight,
        tokens: burst,
        burst,
        retryAfterSeconds: Math.max(1, Math.ceil((weight - burst) / refillPerSecond)),
      };
    }
    // A bucket that has never been written should have taken the INSERT branch,
    // so a missing row means the migration has not run. One second is the safe
    // answer; the next request inserts the row.
    return { allowed: false, kind, weight, tokens: 0, burst, retryAfterSeconds: 1 };
  }
  const elapsedSeconds = Math.max(0, now.getTime() - stored.updated_at) / 1000;
  const available = Math.min(burst, stored.tokens + elapsedSeconds * refillPerSecond);
  const missing = Math.max(0, weight - available);
  return {
    allowed: false,
    kind,
    weight,
    tokens: available,
    burst,
    retryAfterSeconds: Math.max(1, Math.ceil(missing / refillPerSecond)),
  };
}

/**
 * The boost's one formula: a live boost is extended from its end, an expired or absent one starts from
 * now (`?2`), plus the duration (`?3`). Both boost statements below interpolate this text, so a donation
 * by invoice and a donation by code cannot disagree about it.
 */
const BOOST_EXTENSION = 'MAX(COALESCE(boost_until, ?2), ?2) + ?3';

/** Every SQL string this module issues. Exported for the injection test. */
export const SQL = {
  insertAccount: `
    INSERT INTO accounts (auth_issuer, auth_subject, created_at)
    VALUES (?, ?, ?)
    RETURNING id, auth_issuer, auth_subject, created_at
  `,
  findAccountByAuth: `
    SELECT id, auth_issuer, auth_subject, created_at
    FROM accounts
    WHERE auth_issuer = ? AND auth_subject = ?
  `,
  insertTenant: `
    INSERT INTO tenants (id, account_id, status, writes_opt_in, created_at)
    VALUES (?, ?, ?, ?, ?)
    RETURNING id, account_id, status, writes_opt_in, created_at, boost_until
  `,
  getTenant: `
    SELECT id, account_id, status, writes_opt_in, created_at, boost_until
    FROM tenants
    WHERE id = ?
  `,
  insertCredential: `
    INSERT INTO zotero_credentials (
      tenant_id, zotero_user_id, ciphertext, iv, key_version, last_validated_at, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
    RETURNING tenant_id, zotero_user_id, ciphertext, iv, key_version, last_validated_at, revoked_at, created_at
  `,
  getCredential: `
    SELECT tenant_id, zotero_user_id, ciphertext, iv, key_version, last_validated_at, revoked_at, created_at
    FROM zotero_credentials
    WHERE tenant_id = ?
  `,
  getActiveCredential: `
    SELECT tenant_id, zotero_user_id, ciphertext, iv, key_version, last_validated_at, revoked_at, created_at
    FROM zotero_credentials
    WHERE tenant_id = ? AND revoked_at IS NULL
  `,
  getCredentialPermissions: `
    SELECT permissions
    FROM zotero_credentials
    WHERE tenant_id = ? AND revoked_at IS NULL
  `,
  setCredentialPermissions: `
    UPDATE zotero_credentials
    SET permissions = ?
    WHERE tenant_id = ? AND revoked_at IS NULL
  `,
  revokeCredential: `
    UPDATE zotero_credentials
    SET revoked_at = ?
    WHERE tenant_id = ? AND revoked_at IS NULL
  `,
  insertTenantToken: `
    INSERT INTO tenant_tokens (token_hash, tenant_id, created_at)
    VALUES (?, ?, ?)
    RETURNING token_hash, tenant_id, created_at
  `,
  insertAccessToken: `
    INSERT INTO tenant_tokens (token_hash, tenant_id, created_at, id, label)
    SELECT ?1, ?2, ?3, ?4, ?5
    WHERE (SELECT COUNT(*) FROM tenant_tokens WHERE tenant_id = ?2 AND id IS NOT NULL) < ?6
    RETURNING id, label, created_at, last_used_at
  `,
  listAccessTokens: `
    SELECT id, label, created_at, last_used_at
    FROM tenant_tokens
    WHERE tenant_id = ? AND id IS NOT NULL
    ORDER BY created_at, id
  `,
  revokeAccessToken: `
    DELETE FROM tenant_tokens
    WHERE tenant_id = ? AND id = ?
  `,
  deleteAccessTokens: `
    DELETE FROM tenant_tokens
    WHERE tenant_id = ? AND id IS NOT NULL
  `,
  touchAccessToken: `
    UPDATE tenant_tokens
    SET last_used_at = ?2
    WHERE token_hash = ?1 AND id IS NOT NULL AND (last_used_at IS NULL OR last_used_at <= ?3)
  `,
  findTenantByTokenHash: `
    SELECT k.token_hash, k.id AS token_id, k.last_used_at, t.id, t.account_id, t.status, t.writes_opt_in, t.created_at, t.boost_until
    FROM tenant_tokens k
    JOIN tenants t ON t.id = k.tenant_id
    WHERE k.token_hash = ?
  `,
  /**
   * Extend the boost by one donation, atomically.
   *
   * `?1` tenant, `?2` now in epoch milliseconds, `?3` the duration. The new
   * boundary is `MAX(existing, now) + duration`: a live boost is extended from
   * its end, so time accumulates; an expired or absent one starts from now.
   * One statement, so two concurrent donations both land and neither is lost.
   */
  recordBoost: `
    UPDATE tenants
    SET boost_until = ${BOOST_EXTENSION}
    WHERE id = ?1
    RETURNING boost_until
  `,
  /**
   * `recordBoost`, only while a donation code is still spendable (issue #154), including a code linked to a
   * Ko-fi payment whose payment must still be claimable: `?1` tenant, `?2` now, `?3` the duration, `?4` the
   * code's hash. The arithmetic is `BOOST_EXTENSION`, the same text `recordBoost` uses, so there is one
   * formula and one duration. The condition is what keeps a spent or unknown code, or a linked code whose
   * Ko-fi payment was already claimed, from extending a boost when this rides in a batch with the spend;
   * it must run BEFORE the statement that spends the code (see `DonationCodeRepository.redeem`). A code
   * with no `kofi_transaction_id` (operator-issued) passes the link half of the predicate unchanged.
   */
  recordBoostForCode: `
    UPDATE tenants
    SET boost_until = ${BOOST_EXTENSION}
    WHERE id = ?1
      AND EXISTS (
        SELECT 1 FROM donation_codes c
        WHERE c.code_hash = ?4 AND c.redeemed_at IS NULL
          AND (
            c.kofi_transaction_id IS NULL
            OR EXISTS (
              SELECT 1 FROM kofi_donations k
              WHERE k.kofi_transaction_id = c.kofi_transaction_id
                AND k.outcome = ?5 AND k.claimed_at IS NULL
            )
          )
      )
    RETURNING boost_until
  `,
  /**
   * `recordBoost`, only while a Ko-fi payment is still claimable (issue #288): `?1` tenant, `?2` now,
   * `?3` the duration, `?4` the payment's transaction id. The arithmetic is `BOOST_EXTENSION`, the same
   * text `recordBoost` uses, so there is one formula and one duration. The condition is what keeps a
   * claimed or non-`pending` payment from extending a boost when this rides in a batch with the claim; it
   * must run BEFORE the statement that claims the payment (see `KofiDonationRepository.claim`).
   */
  recordBoostForKofiClaim: `
    UPDATE tenants
    SET boost_until = ${BOOST_EXTENSION}
    WHERE id = ?1
      AND EXISTS (SELECT 1 FROM kofi_donations WHERE kofi_transaction_id = ?4 AND outcome = 'pending' AND claimed_at IS NULL)
    RETURNING boost_until
  `,
  incrementUsage: `
    INSERT INTO usage_daily (tenant_id, day, weight)
    VALUES (?, ?, ?)
    ON CONFLICT (tenant_id, day) DO UPDATE
    SET weight = usage_daily.weight + excluded.weight
    RETURNING weight
  `,
  getUsage: `
    SELECT weight
    FROM usage_daily
    WHERE tenant_id = ? AND day = ?
  `,
  /** `?1` tenant, `?2` the usage day. The read and the render counter for that day, separately (0 when there are no rows). */
  usageToday: `
    SELECT
      COALESCE(SUM(CASE WHEN day = ?2 THEN weight END), 0) AS reads,
      COALESCE(SUM(CASE WHEN day = ?2 || ':render' THEN weight END), 0) AS renders
    FROM usage_daily
    WHERE tenant_id = ?1 AND (day = ?2 OR day = ?2 || ':render')
  `,
  /**
   * Charge one request — a single call or a whole batch — against the tenant's
   * one daily pool, in one statement.
   *
   * `?1` tenant, `?2` the plain usage day, `?3` the batch's read weight,
   * `?4` the batch's total weight, `?5` the cap, `?6` the batch's render weight.
   *
   * Reads and renders keep their own rows — that is the breakdown the meter
   * reports — but they share one budget, so the guard is the sum over both rows
   * for the day (`day = ?2 OR day = ?2 || ':render'`, the same predicate
   * `usageToday` uses) plus the batch's whole weight, which must stay at or
   * under the cap. `prior` is materialised once, so both row branches compare
   * against the pool as it stood before the statement and a refusal can emit
   * neither row: a batch takes everything or moves nothing.
   *
   * A row is emitted only when its weight is positive, so a read-only batch
   * writes no render row and a render-only batch writes no read row. The inserts
   * are guarded too: a WHERE that fails writes no row, so a day whose renders
   * spent the budget cannot be joined by the day's first read. `RETURNING`
   * answers the post-charge pool — `prior.pool` plus the whole weight — and a
   * refusal yields no row at all.
   */
  consumeUsage: `
    WITH prior AS MATERIALIZED (
      SELECT COALESCE(SUM(weight), 0) AS pool FROM usage_daily
      WHERE tenant_id = ?1 AND (day = ?2 OR day = ?2 || ':render')
    )
    INSERT INTO usage_daily (tenant_id, day, weight)
    SELECT ?1, ?2, ?3 FROM prior WHERE ?3 > 0 AND prior.pool + ?4 <= ?5
    UNION ALL
    SELECT ?1, ?2 || ':render', ?6 FROM prior WHERE ?6 > 0 AND prior.pool + ?4 <= ?5
    ON CONFLICT (tenant_id, day) DO UPDATE
    SET weight = usage_daily.weight + excluded.weight
    RETURNING (SELECT pool FROM prior) + ?4 AS used
  `,
  /**
   * Top the bucket up by the elapsed time and take the weight, or take nothing.
   *
   * `?1` tenant, `?2` what a brand-new bucket starts with (burst minus this
   * charge), `?3` now in epoch milliseconds, `?4` burst, `?5` refill per second,
   * `?6` the weight. `MAX(0.0, ...)` is what makes a clock that went backwards
   * refill nothing instead of draining the bucket, and it is why the elapsed
   * time is computed here from the row's own instant rather than trusted.
   *
   * The `WHERE` sits on the `DO UPDATE`, so a refusal matches no row to update
   * and `RETURNING` yields nothing: the bucket, its balance and its instant are
   * all left exactly as they were.
   *
   * `updated_at = MAX(updated_at, ?3)` for the same reason the elapsed time is
   * clamped: a request whose clock is behind the stored instant must not rewind
   * it, or the next charge — on a clock that is not behind — would read that
   * gap as time served and refill the bucket for free.
   */
  consumeRate: `
    INSERT INTO usage_rate (tenant_id, tokens, updated_at)
    VALUES (?1, ?2, ?3)
    ON CONFLICT (tenant_id) DO UPDATE SET
      tokens = MIN(?4, tokens + MAX(0.0, (?3 - updated_at) / 1000.0) * ?5) - ?6,
      updated_at = MAX(updated_at, ?3)
    WHERE MIN(?4, tokens + MAX(0.0, (?3 - updated_at) / 1000.0) * ?5) >= ?6
    RETURNING tokens
  `,
  readRate: `
    SELECT tokens, updated_at
    FROM usage_rate
    WHERE tenant_id = ?
  `,
} as const;

interface AccountRow {
  id: number;
  auth_issuer: string;
  auth_subject: string;
  created_at: string;
}

interface TenantRow {
  id: string;
  account_id: number;
  status: string;
  writes_opt_in: number;
  created_at: string;
  boost_until: number | null;
}

interface CredentialRow {
  tenant_id: string;
  zotero_user_id: string;
  ciphertext: string;
  iv: string;
  key_version: number;
  last_validated_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

interface TenantTokenRow {
  token_hash: string;
  tenant_id: string;
  created_at: string;
}

interface TenantByTokenRow extends TenantRow {
  token_hash: string;
  /** Null for a hand-provisioned pilot token. */
  token_id: string | null;
  last_used_at: number | null;
}

interface AccessTokenRow {
  id: string;
  label: string;
  created_at: string;
  last_used_at: number | null;
}

function toAccessToken(row: AccessTokenRow): AccessToken {
  return { id: row.id, label: row.label, createdAt: row.created_at, lastUsedAt: row.last_used_at };
}

function isoNow(): string {
  return new Date().toISOString();
}

function toAccount(row: AccountRow): Account {
  return {
    id: row.id,
    authIssuer: row.auth_issuer,
    authSubject: row.auth_subject,
    createdAt: row.created_at,
  };
}

function toTenant(row: TenantRow): Tenant {
  if (row.status !== 'active' && row.status !== 'read_only' && row.status !== 'suspended') {
    throw new Error(`tenants: unsupported status ${row.status}`);
  }
  return {
    id: row.id,
    accountId: row.account_id,
    status: row.status,
    writesOptIn: row.writes_opt_in === 1,
    createdAt: row.created_at,
    boostUntil: row.boost_until,
  };
}

function toCredential(row: CredentialRow): Credential {
  return {
    tenantId: row.tenant_id,
    zoteroUserId: row.zotero_user_id,
    ciphertext: row.ciphertext,
    iv: row.iv,
    keyVersion: row.key_version,
    lastValidatedAt: row.last_validated_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

function toTenantToken(row: TenantTokenRow): TenantToken {
  return { tokenHash: row.token_hash, tenantId: row.tenant_id, createdAt: row.created_at };
}

export class TenantsRepository {
  constructor(private readonly db: D1Database) {}

  async createAccount(input: CreateAccountInput): Promise<Account> {
    const row = await this.db
      .prepare(SQL.insertAccount)
      .bind(input.authIssuer, input.authSubject, input.createdAt ?? isoNow())
      .first<AccountRow>();
    if (row === null) throw new Error('accounts: insert returned no row');
    return toAccount(row);
  }

  async findAccountByAuth(issuer: string, subject: string): Promise<Account | null> {
    const row = await this.db.prepare(SQL.findAccountByAuth).bind(issuer, subject).first<AccountRow>();
    return row === null ? null : toAccount(row);
  }

  async createTenant(input: CreateTenantInput): Promise<Tenant> {
    const status = input.status ?? 'active';
    const row = await this.db
      .prepare(SQL.insertTenant)
      .bind(input.id, input.accountId, status, input.writesOptIn === true ? 1 : 0, input.createdAt ?? isoNow())
      .first<TenantRow>();
    if (row === null) throw new Error('tenants: insert returned no row');
    return toTenant(row);
  }

  async getTenant(id: string): Promise<Tenant | null> {
    const row = await this.db.prepare(SQL.getTenant).bind(id).first<TenantRow>();
    return row === null ? null : toTenant(row);
  }

  /**
   * Record one donation: boost the tenant for `BOOST_DURATION_DAYS` from the
   * later of its current boundary and `now`. Returns the new `boost_until`
   * instant (epoch ms). Until a payment provider exists the operator calls this.
   */
  /** The boost statement, unrun, for a caller that batches it with another write. Same arithmetic as `recordBoost`. */
  boostStatement(tenantId: string, now: Date): D1PreparedStatement {
    return this.db.prepare(SQL.recordBoost).bind(tenantId, now.getTime(), BOOST_DURATION_MS);
  }

  /**
   * The boost statement for a donation code, unrun, for `DonationCodeRepository.redeem`'s batch. Same
   * arithmetic as `recordBoost`, applied only while the code is still unspent; it answers its new
   * `boost_until` through `RETURNING` and nothing at all when the code was not spendable.
   */
  boostForCodeStatement(tenantId: string, now: Date, codeHash: string): D1PreparedStatement {
    return this.db
      .prepare(SQL.recordBoostForCode)
      .bind(tenantId, now.getTime(), BOOST_DURATION_MS, codeHash, 'pending');
  }

  /**
   * The boost statement for a claimed Ko-fi payment, unrun, for `KofiDonationRepository.claim`'s batch.
   * Same arithmetic as `recordBoost`, applied only while the payment is still `pending` and unclaimed; it
   * answers its new `boost_until` through `RETURNING` and nothing at all when the payment was not
   * claimable.
   */
  boostForKofiClaimStatement(tenantId: string, now: Date, kofiTransactionId: string): D1PreparedStatement {
    return this.db
      .prepare(SQL.recordBoostForKofiClaim)
      .bind(tenantId, now.getTime(), BOOST_DURATION_MS, kofiTransactionId);
  }

  async recordBoost(tenantId: string, now: Date): Promise<number> {
    const row = await this.db
      .prepare(SQL.recordBoost)
      .bind(tenantId, now.getTime(), BOOST_DURATION_MS)
      .first<{ boost_until: number }>();
    if (row === null) throw new Error('tenants: recordBoost matched no tenant');
    return row.boost_until;
  }

  async createCredential(input: CreateCredentialInput): Promise<Credential> {
    const row = await this.db
      .prepare(SQL.insertCredential)
      .bind(
        input.tenantId,
        input.zoteroUserId,
        input.ciphertext,
        input.iv,
        input.keyVersion,
        input.lastValidatedAt ?? null,
        input.createdAt ?? isoNow(),
      )
      .first<CredentialRow>();
    if (row === null) throw new Error('zotero_credentials: insert returned no row');
    return toCredential(row);
  }

  /** The row whether or not it is revoked; `revokedAt` carries the state. */
  async getCredential(tenantId: string): Promise<Credential | null> {
    const row = await this.db.prepare(SQL.getCredential).bind(tenantId).first<CredentialRow>();
    return row === null ? null : toCredential(row);
  }

  /** The row only while it is usable. A revoked key is never served here. */
  async getActiveCredential(tenantId: string): Promise<Credential | null> {
    const row = await this.db.prepare(SQL.getActiveCredential).bind(tenantId).first<CredentialRow>();
    return row === null ? null : toCredential(row);
  }

  /** The stored `access` object Zotero reported for this tenant's live key, as JSON, or null. */
  async getCredentialPermissions(tenantId: string): Promise<string | null> {
    const row = await this.db
      .prepare(SQL.getCredentialPermissions)
      .bind(tenantId)
      .first<{ permissions: string | null }>();
    return row?.permissions ?? null;
  }

  /** Record what the key may do. Never the key; only Zotero's `access` summary. */
  async setCredentialPermissions(tenantId: string, permissions: string): Promise<void> {
    await this.db.prepare(SQL.setCredentialPermissions).bind(permissions, tenantId).run();
  }

  /** Marks a live credential revoked. `false` means it was absent or already revoked. */
  async revokeCredential(tenantId: string, revokedAt: string = isoNow()): Promise<boolean> {
    const result = await this.db.prepare(SQL.revokeCredential).bind(revokedAt, tenantId).run();
    return result.meta.changes > 0;
  }

  async createTenantToken(input: CreateTenantTokenInput): Promise<TenantToken> {
    const row = await this.db
      .prepare(SQL.insertTenantToken)
      .bind(input.tokenHash, input.tenantId, input.createdAt ?? isoNow())
      .first<TenantTokenRow>();
    if (row === null) throw new Error('tenant_tokens: insert returned no row');
    return toTenantToken(row);
  }

  /**
   * The tenant a token hash authenticates, with the stored hash so the caller
   * can compare it in constant time. `null` for an unknown hash; a token whose
   * tenant row is gone resolves to `null` through the join, which is the same
   * refusal as a token that was never issued.
   */
  async findTenantByTokenHash(
    tokenHash: string,
  ): Promise<{ tokenHash: string; tenant: Tenant; selfService: boolean; lastUsedAt: number | null } | null> {
    const row = await this.db.prepare(SQL.findTenantByTokenHash).bind(tokenHash).first<TenantByTokenRow>();
    if (row === null) return null;
    return {
      tokenHash: row.token_hash,
      tenant: toTenant(row),
      selfService: row.token_id !== null,
      lastUsedAt: row.last_used_at,
    };
  }

  /**
   * Store a self-service token if the tenant holds fewer than `ACCESS_TOKEN_LIMIT`. The count and the insert are one
   * statement, so two simultaneous requests cannot both take the last place. `null` means the limit is reached.
   */
  async createAccessToken(input: CreateAccessTokenInput): Promise<AccessToken | null> {
    const row = await this.db
      .prepare(SQL.insertAccessToken)
      .bind(input.tokenHash, input.tenantId, input.createdAt ?? isoNow(), input.id, input.label, ACCESS_TOKEN_LIMIT)
      .first<AccessTokenRow>();
    return row === null ? null : toAccessToken(row);
  }

  /** The tenant's self-service tokens, oldest first. Hand-provisioned pilot tokens are not listed. */
  async listAccessTokens(tenantId: string): Promise<AccessToken[]> {
    const result = await this.db.prepare(SQL.listAccessTokens).bind(tenantId).all<AccessTokenRow>();
    return result.results.map(toAccessToken);
  }

  /** Delete one of the tenant's own tokens. `false` means there was none by that id, or it is another tenant's. */
  async revokeAccessToken(tenantId: string, id: string): Promise<boolean> {
    const result = await this.db.prepare(SQL.revokeAccessToken).bind(tenantId, id).run();
    return result.meta.changes > 0;
  }

  /** Delete every self-service token of the tenant; returns how many went. Pilot tokens stay. */
  async deleteAccessTokens(tenantId: string): Promise<number> {
    const result = await this.db.prepare(SQL.deleteAccessTokens).bind(tenantId).run();
    return result.meta.changes;
  }

  /** Record a use, at most once per `ACCESS_TOKEN_USED_STEP_MS`. The caller has already skipped a fresh stamp. */
  async touchAccessToken(tokenHash: string, nowMs: number): Promise<void> {
    await this.db
      .prepare(SQL.touchAccessToken)
      .bind(tokenHash, nowMs, nowMs - ACCESS_TOKEN_USED_STEP_MS)
      .run();
  }

  /**
   * Adds `weight` to the tenant's counter for one kind; returns the new total.
   *
   * A test shortcut, not a charge: it does not read the pool, so it can push a day past the cap.
   * `consumeUsage` is the guarded path and the only one anything in production calls.
   */
  async incrementUsage(
    tenantId: string,
    weight = 1,
    now: Date = new Date(),
    kind: UsageKind = 'read',
  ): Promise<number> {
    const row = await this.db
      .prepare(SQL.incrementUsage)
      .bind(tenantId, usageCounterKey(now, kind), weight)
      .first<{ weight: number }>();
    if (row === null) throw new Error('usage_daily: increment returned no row');
    return row.weight;
  }

  /** The tenant's counter for one kind on the configured day; zero when untouched. */
  async getUsage(tenantId: string, now: Date = new Date(), kind: UsageKind = 'read'): Promise<number> {
    const row = await this.db
      .prepare(SQL.getUsage)
      .bind(tenantId, usageCounterKey(now, kind))
      .first<{ weight: number }>();
    return row?.weight ?? 0;
  }
}
