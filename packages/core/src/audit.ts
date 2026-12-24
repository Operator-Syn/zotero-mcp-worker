/**
 * D1 repository for the audit of tenant-level actions.
 *
 * The vocabulary is enumerated on purpose, in two places that a test pins to
 * each other: `AUDIT_ACTIONS` and `AUDIT_FIELDS` here, and the CHECK
 * constraints in `migrations/0007_audit_events.sql` as rebuilt by
 * `migrations/0008_donations.sql`, `migrations/0012_audit_credential_rotated.sql`
 * and `migrations/0017_audit_suspension.sql`. The newest rebuild's list is the
 * only one in force -- SQLite cannot alter a CHECK -- so a widening is another
 * rebuild and never an edit. An event outside the
 * vocabulary cannot be stored, so a library read, a search or a document title
 * cannot be written down as an "event" by a caller that means well. The audit
 * says what happened to a tenant, never what is in the tenant's library:
 * contents here would be a second copy of the customer's data outside the
 * tenancy gate, and outside the retention and disconnect paths that delete the
 * first one.
 *
 * Every statement is a constant with `?` placeholders and values arrive only
 * through `bind()`. `at` is epoch milliseconds and is the caller's argument;
 * this module reads neither the clock nor the environment.
 */

export const AUDIT_ACTIONS = [
  'connect',
  'credential_rotated',
  'disconnect',
  'donation_received',
  'donation_refunded',
  'suspended',
  'resumed',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export const AUDIT_FIELDS = ['credential', 'donation', 'status'] as const;
export type AuditField = (typeof AUDIT_FIELDS)[number];

export const AUDIT_ACTOR_KINDS = ['account', 'operator', 'system'] as const;
export type AuditActorKind = (typeof AUDIT_ACTOR_KINDS)[number];

export interface AuditEvent {
  tenantId: string;
  actorKind: AuditActorKind;
  /** The account id as text for an `account` actor; required then, optional otherwise. */
  actorId: string | null;
  action: AuditAction;
  field: AuditField;
  /** PayPal's event id for a donation, null for every other action. */
  eventId?: string | null;
  /** PayPal's money string for a donation, null for every other action. */
  amount?: string | null;
  /** Epoch milliseconds, supplied by the caller. */
  at: number;
}

interface AuditRow {
  tenant_id: string;
  actor_kind: AuditActorKind;
  actor_id: string | null;
  action: AuditAction;
  field: AuditField;
  event_id: string | null;
  amount: string | null;
  at: number;
}

/**
 * Every SQL string this module issues. Exported for the injection test. Named `AUDIT_SQL`, not `SQL`,
 * because `index.ts` re-exports `tenants.ts`'s `SQL` and two `export *` of one name collide.
 */
export const AUDIT_SQL = {
  insertAuditEvent:
    'INSERT INTO audit_events (tenant_id, actor_kind, actor_id, action, field, event_id, amount, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
  /**
   * One `donation_received` row for a spent donation code (issue #154): `?1` tenant, `?2` actor kind,
   * `?3` actor id, `?4` action, `?5` field, `?6` the instant, `?7` the code's hash. The amount is read
   * from the code's row rather than bound, and the row exists only while that code is still unspent and,
   * if linked to a Ko-fi payment, that payment is still `pending` and unclaimed, so inside the redeem batch
   * (before the spend) a spent, unknown or already-claimed code writes no audit row. `event_id` is NULL:
   * it is PayPal's, and a code has none. The hash is used to find the row and is never written.
   */
  insertDonationCodeAudit: `
    INSERT INTO audit_events (tenant_id, actor_kind, actor_id, action, field, event_id, amount, at)
    SELECT ?1, ?2, ?3, ?4, ?5, NULL, c.amount, ?6
    FROM donation_codes c
    WHERE c.code_hash = ?7 AND c.redeemed_at IS NULL
      AND (
        c.kofi_transaction_id IS NULL
        OR EXISTS (
          SELECT 1 FROM kofi_donations k
          WHERE k.kofi_transaction_id = c.kofi_transaction_id
            AND k.claimed_at IS NULL AND k.outcome = 'pending'
        )
      )
  `,
  /**
   * One `donation_received` row for a claimed Ko-fi payment (issue #288): `?1` tenant, `?2` actor kind,
   * `?3` actor id, `?4` action, `?5` field, `?6` the instant, `?7` the payment's transaction id. The amount
   * is read from the payment's row rather than bound, and the row exists only while that payment is still
   * `pending` and unclaimed, so inside the claim batch (before the claim) a claimed or unknown payment
   * writes no audit row. `event_id` is NULL: it is PayPal's, and a Ko-fi payment has none. The transaction
   * id is used to find the row and is never written.
   */
  insertKofiClaimAudit: `
    INSERT INTO audit_events (tenant_id, actor_kind, actor_id, action, field, event_id, amount, at)
    SELECT ?1, ?2, ?3, ?4, ?5, NULL, amount, ?6
    FROM kofi_donations
    WHERE kofi_transaction_id = ?7 AND outcome = 'pending' AND claimed_at IS NULL
  `,
  listAuditEvents:
    'SELECT tenant_id, actor_kind, actor_id, action, field, event_id, amount, at FROM audit_events WHERE tenant_id = ? ORDER BY at ASC, id ASC',
} as const;

export class AuditRepository {
  constructor(private readonly db: D1Database) {}

  /** The insert, unrun, for a caller that batches it with another write. */
  recordStatement(event: AuditEvent): D1PreparedStatement {
    return this.db
      .prepare(AUDIT_SQL.insertAuditEvent)
      .bind(
        event.tenantId,
        event.actorKind,
        event.actorId,
        event.action,
        event.field,
        event.eventId ?? null,
        event.amount ?? null,
        event.at,
      );
  }

  /**
   * The audit row for spending a donation code, unrun, conditional on the code still being unspent (see
   * `AUDIT_SQL.insertDonationCodeAudit`). The actor is always the signed-in account; the amount is the
   * code's own. It must precede the statement that spends the code in the same batch.
   */
  recordDonationCodeStatement(input: {
    tenantId: string;
    /** The account id as text. */
    actorId: string;
    codeHash: string;
    at: number;
  }): D1PreparedStatement {
    const actorKind: AuditActorKind = 'account';
    const action: AuditAction = 'donation_received';
    const field: AuditField = 'donation';
    return this.db
      .prepare(AUDIT_SQL.insertDonationCodeAudit)
      .bind(input.tenantId, actorKind, input.actorId, action, field, input.at, input.codeHash);
  }

  /**
   * The audit row for claiming a Ko-fi payment, unrun, conditional on the payment still being `pending`
   * and unclaimed (see `AUDIT_SQL.insertKofiClaimAudit`). The actor is always the signed-in account; the
   * amount is the payment's own. It must precede the statement that claims the payment in the same batch.
   */
  recordKofiClaimStatement(input: {
    tenantId: string;
    /** The account id as text. */
    actorId: string;
    kofiTransactionId: string;
    at: number;
  }): D1PreparedStatement {
    const actorKind: AuditActorKind = 'account';
    const action: AuditAction = 'donation_received';
    const field: AuditField = 'donation';
    return this.db
      .prepare(AUDIT_SQL.insertKofiClaimAudit)
      .bind(input.tenantId, actorKind, input.actorId, action, field, input.at, input.kofiTransactionId);
  }

  /**
   * Store the event and answer the id of the row it became, so a caller that
   * reacts to the event (a mail, one per recorded action) can key on the row
   * rather than on a literal. A caller that ignores the id is unaffected.
   */
  async record(event: AuditEvent): Promise<number> {
    const row = await this.recordStatement(event).first<{ id: number }>();
    if (row === null) throw new Error('audit: the insert returned no row');
    return row.id;
  }

  async listForTenant(tenantId: string): Promise<AuditEvent[]> {
    const result = await this.db.prepare(AUDIT_SQL.listAuditEvents).bind(tenantId).all<AuditRow>();
    return result.results.map((row) => ({
      tenantId: row.tenant_id,
      actorKind: row.actor_kind,
      actorId: row.actor_id,
      action: row.action,
      field: row.field,
      eventId: row.event_id,
      amount: row.amount,
      at: row.at,
    }));
  }
}
