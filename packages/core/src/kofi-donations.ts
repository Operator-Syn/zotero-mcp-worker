/**
 * The Ko-fi payment record (issue #278): one row per `kofi_transaction_id`, the insert that decides which
 * delivery owns a payment, and the claim that turns a `pending` payment into a boost for the signed-in
 * account whose email matches it (issue #288).
 *
 * Ko-fi retries a delivery until it is answered `200`, with the same transaction id, so idempotency
 * belongs to the schema. `recordIfNew` is one `INSERT ... ON CONFLICT DO NOTHING RETURNING`, the same
 * mutex `email_log.claim` is: a returned row means this delivery owns the payment and an empty answer
 * means an earlier one does. No read precedes the write.
 *
 * Claiming is one batch (see `KofiDonationRepository.claim`): `claimed_at IS NULL` is the mutex in the SQL,
 * so a payment is claimed once however many requests race for it, and a `pending` row is the only kind a
 * claim may act on. Every statement is a constant with `?` placeholders, values arrive only through
 * `bind()`, and the clock is the caller's argument.
 */

import { AuditRepository } from './audit';
import { TenantsRepository } from './tenants';

export type KofiOutcome = 'pending' | 'no_email' | `ignored:${string}`;

/** The claim email's durable delivery state (migration 0026). */
export type KofiEmailStatus = 'none' | 'sending' | 'sent' | 'failed';

/** How long a `sending` claim is honoured before a retry may claim the email again. */
export const KOFI_EMAIL_CLAIM_LEASE_MS = 10 * 60 * 1000;

/** What a claim attempt decided: one execution may send, or why it may not. */
export interface KofiEmailClaim {
  outcome: 'granted' | 'sent' | 'in_progress' | 'not_claimable' | 'error';
  /** The claim number when granted, null otherwise. */
  attempt: number | null;
}

export interface KofiDonationInput {
  kofiTransactionId: string;
  messageId: string;
  type: string;
  amount: string | null;
  currency: string | null;
  /** Only for a qualifying donation that is sent `pending`; null otherwise. */
  email: string | null;
  fromName: string | null;
  /** Epoch milliseconds, supplied by the caller. */
  receivedAt: number;
  /** `pending` for a qualifying donation with an address, otherwise the final outcome. */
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
  claimedAt: number | null;
  claimedTenantId: string | null;
  emailStatus: KofiEmailStatus;
  emailAttempts: number;
  emailClaimedAt: number | null;
  emailSentAt: number | null;
  emailUpdatedAt: number | null;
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
  claimed_at: number | null;
  claimed_tenant_id: string | null;
  email_status: KofiEmailStatus;
  email_attempts: number;
  email_claimed_at: number | null;
  email_sent_at: number | null;
  email_updated_at: number | null;
}

/** A `pending`, unclaimed payment the claim route can offer to its signed-in account. */
export interface KofiClaimableRow {
  kofiTransactionId: string;
  amount: string;
  currency: string | null;
  email: string | null;
  receivedAt: number;
}

interface KofiClaimableRecord {
  kofi_transaction_id: string;
  amount: string;
  currency: string | null;
  email: string | null;
  received_at: number;
}

/** What a claimed payment added. */
export interface KofiDonationClaimed {
  /** The payment's own money string, from its row. */
  amount: string;
  /** Epoch milliseconds the boost now ends. */
  boostUntil: number;
}

const COLUMNS =
  'kofi_transaction_id, message_id, type, amount, currency, email, from_name, received_at, outcome, mail_attempts, claimed_at, claimed_tenant_id, email_status, email_attempts, email_claimed_at, email_sent_at, email_updated_at';

export const KOFI_DONATION_SQL = {
  /** The mutex: a returned row is ownership of the payment, an empty answer is an earlier delivery's. */
  insert: `INSERT INTO kofi_donations (kofi_transaction_id, message_id, type, amount, currency, email, from_name, received_at, outcome)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
ON CONFLICT (kofi_transaction_id) DO NOTHING
RETURNING kofi_transaction_id`,
  byTransaction: `SELECT ${COLUMNS} FROM kofi_donations WHERE kofi_transaction_id = ?1`,
  /**
   * The payments an address can claim: case-insensitive on the address, `pending` only, unclaimed only,
   * oldest first (then by transaction id, so the order is total).
   */
  claimableForEmail: `SELECT kofi_transaction_id, amount, currency, email, received_at
FROM kofi_donations
WHERE lower(email) = lower(?1) AND outcome = 'pending' AND claimed_at IS NULL
ORDER BY received_at ASC, kofi_transaction_id ASC`,
  /**
   * `?1` the instant, `?2` the tenant, `?3` the transaction. The `claimed_at IS NULL` predicate is what
   * makes a payment claimable once: an already-claimed or unknown row matches nothing, and `RETURNING`
   * then answers nothing. The amount comes back from the row, so what a payment is worth is never what a
   * request says.
   */
  claim: `UPDATE kofi_donations
SET claimed_at = ?1, claimed_tenant_id = ?2
WHERE kofi_transaction_id = ?3 AND outcome = 'pending' AND claimed_at IS NULL
RETURNING amount`,
  /**
   * The claim email's send mutex (migration 0026): `?1` the instant, `?2` the transaction, `?3` the
   * lease cutoff. Only a pending, unclaimed payment with no send yet, a failed send, or a `sending`
   * claim older than the lease matches; the UPDATE increments the attempt and returns it.
   */
  claimEmail: `UPDATE kofi_donations
SET email_status = 'sending', email_attempts = email_attempts + 1, email_claimed_at = ?1, email_updated_at = ?1
WHERE kofi_transaction_id = ?2 AND outcome = 'pending' AND claimed_at IS NULL
  AND (email_status IN ('none', 'failed') OR (email_status = 'sending' AND email_claimed_at <= ?3))
RETURNING email_attempts`,
  /** Settle a claimed send as sent; `?3` is the attempt number the claim returned. */
  markEmailSent: `UPDATE kofi_donations
SET email_status = 'sent', email_sent_at = ?1, email_updated_at = ?1
WHERE kofi_transaction_id = ?2 AND email_status = 'sending' AND email_attempts = ?3
RETURNING kofi_transaction_id`,
  /** Settle a claimed send as failed so the next Ko-fi retry may claim it again. */
  markEmailFailed: `UPDATE kofi_donations
SET email_status = 'failed', email_updated_at = ?1
WHERE kofi_transaction_id = ?2 AND email_status = 'sending' AND email_attempts = ?3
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
    claimedAt: record.claimed_at,
    claimedTenantId: record.claimed_tenant_id,
    emailStatus: record.email_status,
    emailAttempts: record.email_attempts,
    emailClaimedAt: record.email_claimed_at,
    emailSentAt: record.email_sent_at,
    emailUpdatedAt: record.email_updated_at,
  };
}

function toClaimable(record: KofiClaimableRecord): KofiClaimableRow {
  return {
    kofiTransactionId: record.kofi_transaction_id,
    amount: record.amount,
    currency: record.currency,
    email: record.email,
    receivedAt: record.received_at,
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
   * The `pending`, unclaimed payments recorded for an address, case-insensitively, oldest first. This is
   * the lookup; the claim itself is decided by `claim`'s UPDATE.
   */
  async claimableForEmail(email: string): Promise<KofiClaimableRow[]> {
    const result = await this.db.prepare(KOFI_DONATION_SQL.claimableForEmail).bind(email).all<KofiClaimableRecord>();
    return result.results.map(toClaimable);
  }

  /**
   * Claim the one send of the donor's claim email (issue #310). The UPDATE is the mutex: a returned
   * attempt means this caller may send, and nothing returned means the payment is not claimable, the
   * email was already sent, or another execution holds a live claim. A `sending` claim older than
   * `KOFI_EMAIL_CLAIM_LEASE_MS` is reclaimable so a crashed execution cannot strand the email.
   */
  async claimEmail(kofiTransactionId: string, now: number): Promise<KofiEmailClaim> {
    const claimed = await this.db
      .prepare(KOFI_DONATION_SQL.claimEmail)
      .bind(now, kofiTransactionId, now - KOFI_EMAIL_CLAIM_LEASE_MS)
      .first<{ email_attempts: number }>();
    if (claimed !== null) return { outcome: 'granted', attempt: claimed.email_attempts };

    const row = await this.byTransaction(kofiTransactionId);
    if (row === null || row.outcome !== 'pending' || row.claimedAt !== null) {
      return { outcome: 'not_claimable', attempt: null };
    }
    if (row.emailStatus === 'sent') return { outcome: 'sent', attempt: null };
    if (row.emailStatus === 'sending') return { outcome: 'in_progress', attempt: null };
    return { outcome: 'error', attempt: null };
  }

  /** Mark a claimed send as sent; false when the claim is stale or already settled. */
  async markEmailSent(kofiTransactionId: string, attempt: number, now: number): Promise<boolean> {
    const row = await this.db
      .prepare(KOFI_DONATION_SQL.markEmailSent)
      .bind(now, kofiTransactionId, attempt)
      .first<{ kofi_transaction_id: string }>();
    return row !== null;
  }

  /** Mark a claimed send as failed; false when the claim is stale or already settled. */
  async markEmailFailed(kofiTransactionId: string, attempt: number, now: number): Promise<boolean> {
    const row = await this.db
      .prepare(KOFI_DONATION_SQL.markEmailFailed)
      .bind(now, kofiTransactionId, attempt)
      .first<{ kofi_transaction_id: string }>();
    return row !== null;
  }

  /**
   * Claim one payment for one tenant, atomically: the boost, the audit row and the claim are one
   * `db.batch()`, and either all three happen or none does. Null means the payment was unknown, not
   * `pending` or already claimed, and nothing was written.
   *
   * THE TRAP, AND THE ORDER THAT AVOIDS IT. A D1 batch is one transaction but does not stop when a
   * statement matches no row, so a claim that matched nothing would still be followed by a boost and an
   * audit row. The boost and the audit row therefore come FIRST, each carrying the condition "this payment
   * is still `pending` and unclaimed", and the claim comes last and flips `claimed_at`. The batch is a
   * single transaction and D1 runs batches one at a time, so every statement sees the same state: a
   * claimable payment gets all three, and a claimed or unknown one gets none. This is not the other
   * obvious shape (claim first, then guard on `claimed_at = now AND claimed_tenant_id = tenant`), because
   * that guard is also true for a second request of the same tenant landing in the same millisecond, which
   * would extend the boost twice for one payment. Nothing here depends on the clock being unique.
   *
   * `now` is read once by the caller and is the instant of the claim, the boost and the audit row. The
   * boost is `TenantsRepository`'s own arithmetic (one constant, one formula), the audit row is
   * `AuditRepository`'s, with the payment's amount read from the payment's row.
   */
  async claim(
    kofiTransactionId: string,
    tenantId: string,
    accountId: number,
    now: number,
  ): Promise<KofiDonationClaimed | null> {
    const boost = new TenantsRepository(this.db).boostForKofiClaimStatement(tenantId, new Date(now), kofiTransactionId);
    const audit = new AuditRepository(this.db).recordKofiClaimStatement({
      tenantId,
      actorId: String(accountId),
      kofiTransactionId,
      at: now,
    });
    const claim = this.db.prepare(KOFI_DONATION_SQL.claim).bind(now, tenantId, kofiTransactionId);

    const [boosted, , claimed] = await this.db.batch<{ boost_until?: number; amount?: string }>([boost, audit, claim]);
    const amount = claimed?.results[0]?.amount;
    const boostUntil = boosted?.results[0]?.boost_until;
    if (amount === undefined || boostUntil === undefined) return null;
    return { amount, boostUntil };
  }
}
