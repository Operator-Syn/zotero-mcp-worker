/**
 * The sign-in side of the accounts table.
 *
 * `tenants.ts` owns the account row as a tenancy subject; this module owns the
 * write a Google callback makes: find the person by `(issuer, subject)` and
 * keep the email current. It is an atomic upsert so two callbacks for one
 * person cannot race a SELECT-then-INSERT into a UNIQUE failure.
 *
 * No `env` reads, prepared statements only, like every module in this package.
 */

import type { Account } from './tenants';

export interface AccountRecord extends Account {
  email: string | null;
  updatedAt: string | null;
  /** Epoch milliseconds when self-service deletion was requested, or null. */
  deletionRequestedAt: number | null;
  /** Epoch milliseconds when the purge is due, or null. */
  deletionScheduledFor: number | null;
}

export interface UpsertAccountInput {
  authIssuer: string;
  authSubject: string;
  email: string;
  /** The sign-in instant; defaults to now. */
  now?: string;
}

export const ACCOUNT_SQL = {
  upsert: `
    INSERT INTO accounts (auth_issuer, auth_subject, email, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (auth_issuer, auth_subject) DO UPDATE
    SET email = excluded.email, updated_at = excluded.updated_at
    RETURNING id, auth_issuer, auth_subject, email, created_at, updated_at, deletion_requested_at, deletion_scheduled_for
  `,
} as const;

interface AccountRecordRow {
  id: number;
  auth_issuer: string;
  auth_subject: string;
  email: string | null;
  created_at: string;
  updated_at: string | null;
  deletion_requested_at: number | null;
  deletion_scheduled_for: number | null;
}

function toAccountRecord(row: AccountRecordRow): AccountRecord {
  return {
    id: row.id,
    authIssuer: row.auth_issuer,
    authSubject: row.auth_subject,
    email: row.email,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletionRequestedAt: row.deletion_requested_at,
    deletionScheduledFor: row.deletion_scheduled_for,
  };
}

export class AccountsRepository {
  constructor(private readonly db: D1Database) {}

  /** Creates the account or refreshes its email; the returned id is stable. */
  async upsertAccount(input: UpsertAccountInput): Promise<AccountRecord> {
    const now = input.now ?? new Date().toISOString();
    const row = await this.db
      .prepare(ACCOUNT_SQL.upsert)
      .bind(input.authIssuer, input.authSubject, input.email, now, now)
      .first<AccountRecordRow>();
    if (row === null) throw new Error('accounts: upsert returned no row');
    return toAccountRecord(row);
  }
}
