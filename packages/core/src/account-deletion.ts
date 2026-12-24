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

export interface AccountDeletionSQL {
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
    UPDATE accounts SET deletion_requested_at = NULL, deletion_scheduled_for = NULL WHERE id = ?
  `,
  due: `
    SELECT id, email, deletion_requested_at, deletion_scheduled_for FROM accounts
    WHERE deletion_requested_at IS NOT NULL AND deletion_scheduled_for IS NOT NULL AND deletion_scheduled_for <= ?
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

  /** Clear both columns; cancelling a non-pending account is a no-op. */
  async cancel(accountId: number): Promise<void> {
    await this.db.prepare(ACCOUNT_DELETION_SQL.cancel).bind(accountId).run();
  }

  /** Accounts whose grace period ended at `nowMs`, oldest due first. */
  async dueAccounts(nowMs: number, limit = 50): Promise<DueAccountDeletion[]> {
    const result = await this.db.prepare(ACCOUNT_DELETION_SQL.due).bind(nowMs, limit).all<DueAccountRow>();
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
   * Anonymise and delete one due account in a single D1 batch. The caller has already re-revoked grants/sessions
   * and deleted R2 copies; if either failed it must not call this, so the account stays due for the next sweep.
   *
   * One fresh placeholder is written to every kept row before the tenant is gone. The batch order is the contract:
   * the updates use the tenant subquery, so they run before `DELETE FROM tenants`. `donation_events`,
   * `donation_codes` and `kofi_donations.claimed_tenant_id` become NULL through the existing ON DELETE SET NULL; their
   * amounts, outcomes and spend state are untouched.
   */
  async purge(accountId: number, placeholder: string, email: string | null): Promise<void> {
    const db = this.db;
    const accountLogKey = `account:${accountId}`;
    const anchor = placeholder;
    await db.batch([
      // Kept rows that named the person become the placeholder. audit_events has no tenant FK since 0028.
      db
        .prepare(
          `UPDATE email_log SET tenant_id = ?1, recipient = ?1
           WHERE tenant_id IN (${accountTenants})
              OR tenant_id = ?3
              OR (?4 IS NOT NULL AND lower(recipient) = lower(?4))`,
        )
        .bind(anchor, accountId, accountLogKey, email),
      db.prepare('DELETE FROM email_consent WHERE address = lower(trim(?1))').bind(email),
      db.prepare('DELETE FROM email_unsubscribe_tokens WHERE address = lower(trim(?1))').bind(email),
      db
        .prepare(
          `UPDATE kofi_donations SET email = ?1, from_name = NULL
           WHERE claimed_tenant_id IN (${accountTenants})
              OR (?3 IS NOT NULL AND email IS NOT NULL AND lower(email) = lower(?3))`,
        )
        .bind(anchor, accountId, email),
      db
        .prepare(`UPDATE donation_invoices SET tenant_id = ?1 WHERE tenant_id IN (${accountTenants})`)
        .bind(anchor, accountId),
      db
        .prepare(
          `UPDATE audit_events SET tenant_id = ?1, actor_kind = 'system', actor_id = ?1
           WHERE tenant_id IN (${accountTenants})`,
        )
        .bind(anchor, accountId),
      // Personal rows go. Explicit deletes keep this independent of every FK cascade, then tenants and the account.
      db.prepare(`DELETE FROM file_links WHERE tenant_id IN (${accountTenants})`).bind(accountId),
      db.prepare(`DELETE FROM zotero_credentials WHERE tenant_id IN (${accountTenants})`).bind(accountId),
      db.prepare(`DELETE FROM tenant_tokens WHERE tenant_id IN (${accountTenants})`).bind(accountId),
      db.prepare(`DELETE FROM usage_daily WHERE tenant_id IN (${accountTenants})`).bind(accountId),
      db.prepare(`DELETE FROM usage_rate WHERE tenant_id IN (${accountTenants})`).bind(accountId),
      db.prepare(`DELETE FROM usage_notices WHERE tenant_id IN (${accountTenants})`).bind(accountId),
      db.prepare(`DELETE FROM tenant_admissions WHERE tenant_id IN (${accountTenants})`).bind(accountId),
      db.prepare('DELETE FROM connect_sessions WHERE account_id = ?').bind(accountId),
      db.prepare(ACCOUNT_DELETION_SQL.deleteTenants).bind(accountId),
      db.prepare(ACCOUNT_DELETION_SQL.deleteAccount).bind(accountId),
    ]);
  }
}
