/**
 * The Ko-fi payment record (issue #278): one row per `kofi_transaction_id`, the insert that decides which
 * delivery owns a payment, and the outcome and attempt counter a retry reads.
 *
 * Ko-fi retries a delivery until it is answered `200`, with the same transaction id, so idempotency
 * belongs to the schema. `recordIfNew` is one `INSERT ... ON CONFLICT DO NOTHING RETURNING`, the same
 * mutex `email_log.claim` is: a returned row means this delivery owns the payment and an empty answer
 * means an earlier one does. No read precedes the write.
 *
 * `outcome` moves only along `pending|mail_failed -> code_sent|mail_failed`; the guard is in the SQL, so a
 * payment whose code was mailed is never put back. Every statement is a constant with `?` placeholders,
 * values arrive only through `bind()`, and the clock is the caller's argument.
 */

export type KofiOutcome = 'pending' | 'code_sent' | 'mail_failed' | 'no_email' | `ignored:${string}`;

/** The two outcomes a retried delivery may act on. Every other outcome is final. */
export function kofiOutcomeRetryable(outcome: string): boolean {
  return outcome === 'pending' || outcome === 'mail_failed';
}

export interface KofiDonationInput {
  kofiTransactionId: string;
  messageId: string;
  type: string;
  amount: string | null;
  currency: string | null;
  /** Only for a payment that will be mailed a code; null otherwise. */
  email: string | null;
  fromName: string | null;
  /** Epoch milliseconds, supplied by the caller. */
  receivedAt: number;
  /** The first outcome: `pending` for a payment about to be minted for, otherwise the final one. */
  outcome: KofiOutcome;
}

export interface KofiDonationRow {
  kofiTransactionId: string;
  messageId: string;
  type: string;
  amount: string | null;
  currency: string | null;
  email: string | null;
  fromName: string | null;
  receivedAt: number;
  outcome: string;
  mailAttempts: number;
}

interface KofiDonationRecord {
  kofi_transaction_id: string;
  message_id: string;
  type: string;
  amount: string | null;
  currency: string | null;
  email: string | null;
  from_name: string | null;
  received_at: number;
  outcome: string;
  mail_attempts: number;
}

const COLUMNS =
  'kofi_transaction_id, message_id, type, amount, currency, email, from_name, received_at, outcome, mail_attempts';

export const KOFI_DONATION_SQL = {
  /** The mutex: a returned row is ownership of the payment, an empty answer is an earlier delivery's. */
  insert: `INSERT INTO kofi_donations (kofi_transaction_id, message_id, type, amount, currency, email, from_name, received_at, outcome)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
ON CONFLICT (kofi_transaction_id) DO NOTHING
RETURNING kofi_transaction_id`,
  byTransaction: `SELECT ${COLUMNS} FROM kofi_donations WHERE kofi_transaction_id = ?1`,
  /** Counts the send about to begin; answers nothing for a payment whose outcome is already final. */
  beginAttempt: `UPDATE kofi_donations
SET mail_attempts = mail_attempts + 1
WHERE kofi_transaction_id = ?1 AND outcome IN ('pending', 'mail_failed')
RETURNING mail_attempts`,
  /** Guarded like `email_log.settle`: a final outcome is never rewritten. */
  settle: `UPDATE kofi_donations
SET outcome = ?2
WHERE kofi_transaction_id = ?1 AND outcome IN ('pending', 'mail_failed')
RETURNING kofi_transaction_id`,
} as const;

function toRow(record: KofiDonationRecord): KofiDonationRow {
  return {
    kofiTransactionId: record.kofi_transaction_id,
    messageId: record.message_id,
    type: record.type,
    amount: record.amount,
    currency: record.currency,
    email: record.email,
    fromName: record.from_name,
    receivedAt: record.received_at,
    outcome: record.outcome,
    mailAttempts: record.mail_attempts,
  };
}

export class KofiDonationRepository {
  constructor(private readonly db: D1Database) {}

  /** Insert the payment; true only when this call created the row. False is a retry of an earlier delivery. */
  async recordIfNew(input: KofiDonationInput): Promise<boolean> {
    const row = await this.db
      .prepare(KOFI_DONATION_SQL.insert)
      .bind(
        input.kofiTransactionId,
        input.messageId,
        input.type,
        input.amount,
        input.currency,
        input.email,
        input.fromName,
        input.receivedAt,
        input.outcome,
      )
      .first<{ kofi_transaction_id: string }>();
    return row !== null;
  }

  async byTransaction(kofiTransactionId: string): Promise<KofiDonationRow | null> {
    const record = await this.db
      .prepare(KOFI_DONATION_SQL.byTransaction)
      .bind(kofiTransactionId)
      .first<KofiDonationRecord>();
    return record === null ? null : toRow(record);
  }

  /**
   * Count the send about to begin and return its number (1 for the first). Null when the payment's
   * outcome is already final or the row is unknown: nothing may be minted or sent for it.
   */
  async beginAttempt(kofiTransactionId: string): Promise<number | null> {
    const row = await this.db
      .prepare(KOFI_DONATION_SQL.beginAttempt)
      .bind(kofiTransactionId)
      .first<{ mail_attempts: number }>();
    return row === null ? null : row.mail_attempts;
  }

  /** Move a `pending` or `mail_failed` payment to its outcome. False when it was already final. */
  async settle(kofiTransactionId: string, outcome: 'code_sent' | 'mail_failed'): Promise<boolean> {
    const row = await this.db
      .prepare(KOFI_DONATION_SQL.settle)
      .bind(kofiTransactionId, outcome)
      .first<{ kofi_transaction_id: string }>();
    return row !== null;
  }
}
