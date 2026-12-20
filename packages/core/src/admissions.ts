/**
 * The operator's beta allow-list, over migration `0013_admissions.sql`.
 *
 * A tenant without a row here signs in and uses nothing: the gate in
 * `apps/mcp/src/principal.ts` and every Connect route that hands a tenant its
 * capability refuse it with `403 not_admitted`. `/connect/state` is the one
 * route that still answers, with `admitted: false`, because that is how the
 * person finds out where they stand.
 *
 * Admission is not a term and not a payment. The donation model replaced
 * prepaid terms, so a row never expires and nothing here grants one; `at` is
 * the operator's own clock reading, passed in, never read here.
 *
 * Every statement is a constant with `?` placeholders and values only arrive
 * through `bind()`, like the rest of this package. `ADMISSION_SQL` is exported so the
 * injection test reads the exact strings the module sends.
 */

export interface Admission {
  tenantId: string;
  /** Epoch milliseconds of the operator's decision. */
  admittedAt: number;
  /** The operator's label. Not a secret, and never a credential. */
  admittedBy: string;
  note: string | null;
}

export interface AdmitInput {
  tenantId: string;
  /** Epoch milliseconds, from the caller. The repository reads no clock. */
  at: number;
  by: string;
  note?: string | null;
}

/** What the route and the operator script ask: is this tenant in the beta, and since when. */
export const ADMISSION_SQL = {
  isAdmitted: `
    SELECT 1 FROM tenant_admissions WHERE tenant_id = ?
  `,
  admit: `
    INSERT INTO tenant_admissions (tenant_id, admitted_at, admitted_by, note)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (tenant_id) DO NOTHING
  `,
  admitted: `
    SELECT tenant_id, admitted_at, admitted_by, note
    FROM tenant_admissions
    WHERE tenant_id = ?
  `,
} as const;

export class AdmissionRepository {
  constructor(private readonly db: D1Database) {}

  /** One prepared statement; `true` only for a row that exists. */
  async isAdmitted(tenantId: string): Promise<boolean> {
    const row = await this.db.prepare(ADMISSION_SQL.isAdmitted).bind(tenantId).first<{ 1: number }>();
    return row !== null;
  }

  /**
   * Record the decision. Admitting twice is not an error and does not rewrite
   * the first one: `DO NOTHING` keeps the original operator, instant and note,
   * so a second run cannot launder who admitted the tenant or when.
   */
  async admit(input: AdmitInput): Promise<void> {
    await this.db
      .prepare(ADMISSION_SQL.admit)
      .bind(input.tenantId, input.at, input.by, input.note ?? null)
      .run();
  }

  /** The read shape a route needs; `null` when the tenant is not admitted. */
  async admitted(tenantId: string): Promise<Admission | null> {
    const row = await this.db
      .prepare(ADMISSION_SQL.admitted)
      .bind(tenantId)
      .first<{ tenant_id: string; admitted_at: number; admitted_by: string; note: string | null }>();
    if (row === null) return null;
    return {
      tenantId: row.tenant_id,
      admittedAt: row.admitted_at,
      admittedBy: row.admitted_by,
      note: row.note,
    };
  }
}
