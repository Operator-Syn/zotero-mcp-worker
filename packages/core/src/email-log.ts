/**
 * The send log: one row per message the deployment tried to send, and the
 * insert that decides which attempt is allowed to send it.
 *
 * `claim` is the mutex. It is one `INSERT ... ON CONFLICT DO NOTHING
 * RETURNING`, the same mechanism `recordNotices` uses in `notices.ts`: a
 * returned row means this attempt owns `(tenant, template, key)`, an empty
 * answer means an earlier attempt does and the caller must not send. There is
 * no read-then-write check anywhere, because two racing deliveries both pass
 * a check. `settle` then moves the claimed row to its outcome once.
 *
 * A row holds identifiers and an outcome, never the mail: no subject, no body,
 * no variable, no secret. Everything arrives as an argument, so nothing here
 * reads `env` or a clock. `packages/core/docs/07-email-log.md` owns the
 * reasoning.
 */

export type EmailStatus = 'pending' | 'sent' | 'failed';

export interface EmailLogRow {
  id: number;
  tenantId: string;
  template: string;
  idempotencyKey: string;
  recipient: string;
  status: EmailStatus;
  providerMessageId: string | null;
  error: string | null;
  createdAt: number;
  settledAt: number | null;
}

interface EmailLogRecord {
  id: number;
  tenant_id: string;
  template: string;
  idempotency_key: string;
  recipient: string;
  status: EmailStatus;
  provider_message_id: string | null;
  error: string | null;
  created_at: number;
  settled_at: number | null;
}

const COLUMNS =
  'id, tenant_id, template, idempotency_key, recipient, status, provider_message_id, error, created_at, settled_at';

export const EMAIL_LOG_SQL = {
  /** The mutex: a returned row is ownership of the key, an empty answer is somebody else's. */
  claim: `INSERT INTO email_log (tenant_id, template, idempotency_key, recipient, status, created_at)
VALUES (?1, ?2, ?3, ?4, 'pending', ?5)
ON CONFLICT (tenant_id, template, idempotency_key) DO NOTHING
RETURNING ${COLUMNS}`,
  /** Guarded on `pending`, so a row settles at most once and a settled row is never rewritten. */
  settle: `UPDATE email_log
SET status = ?2, provider_message_id = ?3, error = ?4, settled_at = ?5
WHERE id = ?1 AND status = 'pending'
RETURNING ${COLUMNS}`,
  byKey: `SELECT ${COLUMNS} FROM email_log WHERE tenant_id = ?1 AND template = ?2 AND idempotency_key = ?3`,
} as const;

export interface ClaimInput {
  tenantId: string;
  template: string;
  idempotencyKey: string;
  recipient: string;
  at: number;
}

export interface SettleInput {
  status: 'sent' | 'failed';
  providerMessageId?: string | null;
  error?: string | null;
  at: number;
}

function toRow(record: EmailLogRecord): EmailLogRow {
  return {
    id: record.id,
    tenantId: record.tenant_id,
    template: record.template,
    idempotencyKey: record.idempotency_key,
    recipient: record.recipient,
    status: record.status,
    providerMessageId: record.provider_message_id,
    error: record.error,
    createdAt: record.created_at,
    settledAt: record.settled_at,
  };
}

export class EmailLogRepository {
  constructor(private readonly db: D1Database) {}

  /**
   * Take the key. The row that comes back is this attempt's to settle; `null`
   * means the key is already spent and nothing may be sent.
   */
  async claim(input: ClaimInput): Promise<EmailLogRow | null> {
    const record = await this.db
      .prepare(EMAIL_LOG_SQL.claim)
      .bind(input.tenantId, input.template, input.idempotencyKey, input.recipient, input.at)
      .first<EmailLogRecord>();
    return record === null ? null : toRow(record);
  }

  /**
   * Move a `pending` row to its outcome. Returns the settled row, or `null`
   * when the row was not `pending` (already settled, or no such id): it
   * settles at most once.
   */
  async settle(id: number, input: SettleInput): Promise<EmailLogRow | null> {
    const record = await this.db
      .prepare(EMAIL_LOG_SQL.settle)
      .bind(id, input.status, input.providerMessageId ?? null, input.error ?? null, input.at)
      .first<EmailLogRecord>();
    return record === null ? null : toRow(record);
  }

  /** The row for one intent, in any status, or `null` when it was never attempted. */
  async byKey(tenantId: string, template: string, idempotencyKey: string): Promise<EmailLogRow | null> {
    const record = await this.db
      .prepare(EMAIL_LOG_SQL.byKey)
      .bind(tenantId, template, idempotencyKey)
      .first<EmailLogRecord>();
    return record === null ? null : toRow(record);
  }
}
