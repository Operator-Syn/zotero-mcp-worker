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
 * The `usage_daily.day` key for one kind. Reads keep the plain day key the
 * schema always wrote; every other kind suffixes the same day with `:<kind>`,
 * so two independent counters share the table's existing `(tenant_id, day)`
 * primary key without a migration. Both roll at the same boundary because the
 * date prefix is still `usageDay()`.
 */
export function usageCounterKey(now: Date, kind: UsageKind, offsetMinutes: number = USAGE_DAY_OFFSET_MINUTES): string {
  const day = usageDay(now, offsetMinutes);
  return kind === 'read' ? day : `${day}:${kind}`;
}

export interface UsageAllowed {
  allowed: true;
  kind: UsageKind;
  /** The counter after this charge, in read-equivalents. */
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
 * Consume one request's daily budget for `tenantId`.
 *
 * The charge is one atomic statement: the row is inserted or incremented only
 * while the resulting total stays at or under the cap, so a refusal leaves the
 * counter where it was and two concurrent requests cannot both take the last
 * unit. A refusal carries the next boundary, never an estimate.
 *
 * This is the only cap check. A caller consumes once, where the request is
 * admitted, before a tool runs. The deployment credential path has no tenant
 * and does not call this at all — that is a decision, documented in the Worker.
 */
export async function consumeUsage(
  db: D1Database,
  tenantId: string,
  kind: UsageKind,
  now: Date,
): Promise<UsageDecision> {
  const weight = USAGE_WEIGHTS[kind];
  const resetAt = usageReset(now).toISOString();
  const row = await db
    .prepare(SQL.consumeUsage)
    .bind(tenantId, usageCounterKey(now, kind), weight, USAGE_DAILY_CAP)
    .first<{ weight: number }>();
  if (row === null) {
    return {
      allowed: false,
      kind,
      weight,
      limit: USAGE_DAILY_CAP,
      resetAt,
      retryAfterSeconds: Math.ceil((Date.parse(resetAt) - now.getTime()) / 1000),
    };
  }
  return { allowed: true, kind, used: row.weight, limit: USAGE_DAILY_CAP, resetAt };
}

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
    RETURNING id, account_id, status, writes_opt_in, created_at
  `,
  getTenant: `
    SELECT id, account_id, status, writes_opt_in, created_at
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
  findTenantByTokenHash: `
    SELECT k.token_hash, t.id, t.account_id, t.status, t.writes_opt_in, t.created_at
    FROM tenant_tokens k
    JOIN tenants t ON t.id = k.tenant_id
    WHERE k.token_hash = ?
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
  consumeUsage: `
    INSERT INTO usage_daily (tenant_id, day, weight)
    VALUES (?, ?, ?)
    ON CONFLICT (tenant_id, day) DO UPDATE
    SET weight = usage_daily.weight + excluded.weight
    WHERE usage_daily.weight + excluded.weight <= ?
    RETURNING weight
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
  async findTenantByTokenHash(tokenHash: string): Promise<{ tokenHash: string; tenant: Tenant } | null> {
    const row = await this.db.prepare(SQL.findTenantByTokenHash).bind(tokenHash).first<TenantByTokenRow>();
    return row === null ? null : { tokenHash: row.token_hash, tenant: toTenant(row) };
  }

  /** Adds `weight` to the tenant's counter for one kind; returns the new total. */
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
