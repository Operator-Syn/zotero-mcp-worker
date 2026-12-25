/**
 * Account deletion: the durable 7-day grace state and the purge statements (issue #324).
 *
 * A request records two epoch-millisecond instants on the account row and is idempotent: a repeat keeps the first
 * request's instants, so pressing twice cannot extend the grace period. The Worker that receives the request ends
 * sessions and revokes grants; this module owns the D1 half and the purge, which anonymises logging, money and audit
 * rows under one `deleted-user-<random hex>` placeholder before deleting the personal rows and the account.
 *
 * No `env` reads, prepared statements only, like every module in this package. The clock and the placeholder are
 * arguments, so a test can pin both and the caller decides when an account is due.
 */

/** Days between the request and the purge. */
export const ACCOUNT_DELETION_GRACE_DAYS = 7;
/** The grace period in milliseconds; `deletion_scheduled_for = deletion_requested_at + this`. */
export const ACCOUNT_DELETION_GRACE_MS = ACCOUNT_DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000;

/** The prefix every anonymised reference carries while the account is gone. */
export const ACCOUNT_DELETION_PLACEHOLDER_PREFIX = 'deleted-user-';

/** A fresh placeholder, `deleted-user-` plus 16 lowercase hex characters from 8 random bytes. */
export function newAccountDeletionPlaceholder(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return `${ACCOUNT_DELETION_PLACEHOLDER_PREFIX}${hex}`;
}

export interface AccountDeletionState {
  /** Epoch milliseconds. */
  readonly requestedAt: number;
  /** Epoch milliseconds; seven days after `requestedAt`. */
  readonly scheduledFor: number;
}

export interface DueAccountDeletion extends AccountDeletionState {
  readonly accountId: number;
  readonly email: string | null;
}

/**
 * How long a purge claim holds before another sweep may take it over. A sweep revokes, deletes R2 copies and runs one
 * D1 batch, all well inside this; a longer-lived claim means the Worker died holding it.
 */
export const ACCOUNT_DELETION_CLAIM_LEASE_MS = 15 * 60 * 1000;

export interface AccountDeletionSQL {
  readonly claim: string;
  readonly release: string;
  readonly request: string;
  readonly state: string;
  readonly cancel: string;
  readonly due: string;
  readonly tenants: string;
  readonly deleteTenants: string;
  readonly deleteAccount: string;
}

const accountTenants = 'SELECT id FROM tenants WHERE account_id = ?';

export const ACCOUNT_DELETION_SQL = {
  request: `
    UPDATE accounts
    SET deletion_requested_at = COALESCE(deletion_requested_at, ?1),
        deletion_scheduled_for = COALESCE(deletion_scheduled_for, ?1 + ?2)
    WHERE id = ?3
    RETURNING deletion_requested_at, deletion_scheduled_for
  `,
  state: `
    SELECT deletion_requested_at, deletion_scheduled_for FROM accounts WHERE id = ?
  `,
  cancel: `
    UPDATE accounts SET deletion_requested_at = NULL, deletion_scheduled_for = NULL
    WHERE id = ? AND deletion_purge_started_at IS NULL
    RETURNING id
  `,
  claim: `
    UPDATE accounts SET deletion_purge_started_at = ?1
    WHERE id = ?2 AND deletion_requested_at IS NOT NULL AND deletion_scheduled_for IS NOT NULL
      AND deletion_scheduled_for <= ?1
      AND (deletion_purge_started_at IS NULL OR deletion_purge_started_at <= ?1 - ?3)
    RETURNING id
  `,
  release: `
    UPDATE accounts SET deletion_purge_started_at = NULL WHERE id = ?1 AND deletion_purge_started_at = ?2
  `,
  due: `
    SELECT id, email, deletion_requested_at, deletion_scheduled_for FROM accounts
    WHERE deletion_requested_at IS NOT NULL AND deletion_scheduled_for IS NOT NULL AND deletion_scheduled_for <= ?
      AND (deletion_purge_started_at IS NULL OR deletion_purge_started_at <= ? - ${ACCOUNT_DELETION_CLAIM_LEASE_MS})
    ORDER BY deletion_scheduled_for ASC, id ASC
    LIMIT ?
  `,
  tenants: `
    SELECT id FROM tenants WHERE account_id = ? ORDER BY id ASC
  `,
  deleteTenants: `
    DELETE FROM tenants WHERE account_id = ?
  `,
  deleteAccount: `
    DELETE FROM accounts WHERE id = ?
  `,
} as const;

interface AccountDeletionRow {
  deletion_requested_at: number | null;
  deletion_scheduled_for: number | null;
}

interface DueAccountRow {
  id: number;
  email: string | null;
  deletion_requested_at: number;
  deletion_scheduled_for: number;
}

export class AccountDeletionRepository {
  constructor(private readonly db: D1Database) {}

  /** Record a request at `nowMs`; a repeat keeps the original instants. */
  async request(accountId: number, nowMs: number): Promise<AccountDeletionState> {
    const row = await this.db
      .prepare(ACCOUNT_DELETION_SQL.request)
      .bind(nowMs, ACCOUNT_DELETION_GRACE_MS, accountId)
      .first<AccountDeletionRow>();
    if (row === null || row.deletion_requested_at === null || row.deletion_scheduled_for === null) {
      throw new Error('accounts: deletion request returned no row');
    }
    return { requestedAt: row.deletion_requested_at, scheduledFor: row.deletion_scheduled_for };
  }

  /** The pending state, or null when the account is not scheduled for deletion. */
  async state(accountId: number): Promise<AccountDeletionState | null> {
    const row = await this.db.prepare(ACCOUNT_DELETION_SQL.state).bind(accountId).first<AccountDeletionRow>();
    if (row === null || row.deletion_requested_at === null) return null;
    return {
      requestedAt: row.deletion_requested_at,
      scheduledFor: row.deletion_scheduled_for ?? row.deletion_requested_at + ACCOUNT_DELETION_GRACE_MS,
    };
  }

  /**
   * Clear both columns; cancelling a non-pending account is a no-op. Returns false when a purge has claimed the
   * account, in which case nothing was cleared and the caller must answer 409.
   */
  async cancel(accountId: number): Promise<boolean> {
    // Twice: a claim released between the update and the read below would otherwise answer a cancel that cleared nothing.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const row = await this.db.prepare(ACCOUNT_DELETION_SQL.cancel).bind(accountId).first<{ id: number }>();
      if (row !== null) return true;
      const claimed = await this.db
        .prepare(
          'SELECT deletion_requested_at AS requested, deletion_purge_started_at AS at FROM accounts WHERE id = ?',
        )
        .bind(accountId)
        .first<{ requested: number | null; at: number | null }>();
      // Gone, or never requested: nothing to cancel. Claimed: refused.
      if (claimed === null || (claimed.requested === null && claimed.at === null)) return true;
      if (claimed.at !== null) return false;
    }
    return false;
  }

  /**
   * Take the purge claim for a due account. Returns false when the account is not due, was cancelled since the
   * snapshot, or another sweep holds a live claim; the caller then skips it. `nowMs` is the claim's value.
   */
  async claimPurge(accountId: number, nowMs: number): Promise<boolean> {
    const row = await this.db
      .prepare(ACCOUNT_DELETION_SQL.claim)
      .bind(nowMs, accountId, ACCOUNT_DELETION_CLAIM_LEASE_MS)
      .first<{ id: number }>();
    return row !== null;
  }

  /** Give the claim back after a failure before the row batch, so the next sweep retries the account. */
  async releasePurge(accountId: number, claim: number): Promise<void> {
    await this.db.prepare(ACCOUNT_DELETION_SQL.release).bind(accountId, claim).run();
  }

  /** Accounts whose grace period ended at `nowMs`, oldest due first. */
  async dueAccounts(nowMs: number, limit = 50): Promise<DueAccountDeletion[]> {
    const result = await this.db.prepare(ACCOUNT_DELETION_SQL.due).bind(nowMs, nowMs, limit).all<DueAccountRow>();
    return result.results.map((row) => ({
      accountId: row.id,
      email: row.email,
      requestedAt: row.deletion_requested_at,
      scheduledFor: row.deletion_scheduled_for,
    }));
  }

  /** The tenant ids belonging to an account, for the R2 copy deletion. */
  async tenantsForAccount(accountId: number): Promise<string[]> {
    const result = await this.db.prepare(ACCOUNT_DELETION_SQL.tenants).bind(accountId).all<{ id: string }>();
    return result.results.map((row) => row.id);
  }

  /** Delete every bearer token for the account's tenants (the request's revocation step). */
  async deleteTenantTokens(accountId: number): Promise<void> {
    await this.db.prepare(`DELETE FROM tenant_tokens WHERE tenant_id IN (${accountTenants})`).bind(accountId).run();
  }

  /**
   * Anonymise and delete one claimed account in a single D1 batch. The caller has already taken the purge claim
   * (`claimPurge`, whose instant is `claim`), re-revoked grants/sessions and deleted R2 copies; if any of that failed
   * it must not call this, so the account stays due for the next sweep.
   *
   * Every statement matches only while the account row still carries `claim`, so a purge that lost its claim changes
   * nothing, and the closing account delete must change exactly one row or the call throws.
   *
   * One fresh placeholder is written to every kept row before the tenant is gone. The batch order is the contract:
   * the updates use the tenant subquery, so they run before `DELETE FROM tenants`. `donation_events`,
   * `donation_codes` and `kofi_donations.claimed_tenant_id` become NULL through the existing ON DELETE SET NULL; their
   * amounts, outcomes and spend state are untouched.
   */
  async purge(accountId: number, placeholder: string, email: string | null, claim: number): Promise<void> {
    const db = this.db;
    const accountLogKey = `account:${accountId}`;
    const anchor = placeholder;
    // The claim guard and the tenant subquery, numbered by the statement that uses them.
    const held = (account: number, at: number) =>
      `EXISTS (SELECT 1 FROM accounts WHERE id = ?${account} AND deletion_purge_started_at = ?${at})`;
    const tenants = (account: number) => `SELECT id FROM tenants WHERE account_id = ?${account}`;
    const personal = (table: string) =>
      db.prepare(`DELETE FROM ${table} WHERE tenant_id IN (${tenants(1)}) AND ${held(1, 2)}`).bind(accountId, claim);
    const results = await db.batch([
      // Kept rows that named the person become the placeholder. audit_events has no tenant FK since 0028.
      db
        .prepare(
          `UPDATE email_log SET tenant_id = ?1, recipient = ?1
           WHERE (tenant_id IN (${tenants(2)})
              OR tenant_id = ?3
              OR (?4 IS NOT NULL AND lower(recipient) = lower(?4)))
             AND ${held(2, 5)}`,
        )
        .bind(anchor, accountId, accountLogKey, email, claim),
      db
        .prepare(`DELETE FROM email_consent WHERE address = lower(trim(?1)) AND ${held(2, 3)}`)
        .bind(email, accountId, claim),
      db
        .prepare(`DELETE FROM email_unsubscribe_tokens WHERE address = lower(trim(?1)) AND ${held(2, 3)}`)
        .bind(email, accountId, claim),
      db
        .prepare(
          `UPDATE kofi_donations SET email = ?1, from_name = NULL
           WHERE (claimed_tenant_id IN (${tenants(2)})
              OR (?3 IS NOT NULL AND email IS NOT NULL AND lower(email) = lower(?3)))
             AND ${held(2, 4)}`,
        )
        .bind(anchor, accountId, email, claim),
      db
        .prepare(`UPDATE donation_invoices SET tenant_id = ?1 WHERE tenant_id IN (${tenants(2)}) AND ${held(2, 3)}`)
        .bind(anchor, accountId, claim),
      db
        .prepare(
          `UPDATE audit_events SET tenant_id = ?1, actor_kind = 'system', actor_id = ?1
           WHERE tenant_id IN (${tenants(2)}) AND ${held(2, 3)}`,
        )
        .bind(anchor, accountId, claim),
      // Personal rows go. Explicit deletes keep this independent of every FK cascade, then tenants and the account.
      personal('file_links'),
      personal('zotero_credentials'),
      personal('tenant_tokens'),
      personal('usage_daily'),
      personal('usage_rate'),
      personal('usage_notices'),
      personal('tenant_admissions'),
      db.prepare(`DELETE FROM connect_sessions WHERE account_id = ?1 AND ${held(1, 2)}`).bind(accountId, claim),
      db.prepare(`DELETE FROM tenants WHERE account_id = ?1 AND ${held(1, 2)}`).bind(accountId, claim),
      db.prepare('DELETE FROM accounts WHERE id = ?1 AND deletion_purge_started_at = ?2').bind(accountId, claim),
    ]);
    const removed = results[results.length - 1]?.meta.changes ?? 0;
    if (removed !== 1) {
      // The claim was lost (taken over after the lease, or the account is gone), so every guarded statement above
      // matched nothing. Say so loudly so the sweep counts a failure rather than a purge.
      throw new Error(`account deletion: account ${accountId} was not purged because its claim was lost`);
    }
  }
}
