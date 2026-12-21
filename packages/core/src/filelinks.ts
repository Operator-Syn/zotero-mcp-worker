/**
 * The D1 record behind a download link (issue #90, migration 0011).
 *
 * A link is an opaque random token whose SHA-256 names one tenant's one stored object for a short while. The token is
 * made by the caller and never stored; this module sees only its hash and takes the clock as an argument, like the rest
 * of the package. Prepared statements only.
 *
 * An ended row still holds a token hash, a tenant, an object key and a filename, so it must not outlive its link: `create`
 * sweeps on every new link, and `deleteExpired` is what the Worker's cron calls, so a row is dropped on the next sweep
 * (at most one cron interval) instead of waiting for a tenant that never makes another link (#212).
 */

/** How long a link serves its file. Ten minutes: long enough for a person or an assistant to follow it, short enough that a URL left in a transcript is dead. */
export const FILE_LINK_TTL_MS = 10 * 60 * 1000;

export const FILE_LINK_SQL = {
  insert: `
    INSERT INTO file_links (token_hash, tenant_id, object_key, filename, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `,
  sweep: `
    DELETE FROM file_links WHERE expires_at <= ?
  `,
  find: `
    SELECT tenant_id, object_key, filename, expires_at
    FROM file_links
    WHERE token_hash = ? AND expires_at > ?
  `,
  deleteForTenant: `
    DELETE FROM file_links WHERE tenant_id = ?
  `,
} as const;

export interface FileLink {
  tenantId: string;
  objectKey: string;
  filename: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface CreateFileLinkInput {
  /** SHA-256 of the token, lowercase hex. Never the token. */
  tokenHash: string;
  tenantId: string;
  objectKey: string;
  filename: string;
  /** The clock, in epoch milliseconds. */
  now: number;
}

interface FileLinkRow {
  tenant_id: string;
  object_key: string;
  filename: string;
  expires_at: number;
}

export class FileLinksRepository {
  constructor(private readonly db: D1Database) {}

  /** Store a link that ends `FILE_LINK_TTL_MS` after `now`, and drop every link that has already ended, in one batch. Returns the end. */
  async create(input: CreateFileLinkInput): Promise<number> {
    const expiresAt = input.now + FILE_LINK_TTL_MS;
    await this.db.batch([
      this.db.prepare(FILE_LINK_SQL.sweep).bind(input.now),
      this.db
        .prepare(FILE_LINK_SQL.insert)
        .bind(input.tokenHash, input.tenantId, input.objectKey, input.filename, expiresAt),
    ]);
    return expiresAt;
  }

  /**
   * Drop every link that has ended at `now`, whoever's it is, and return how many went (#212).
   *
   * `create` already sweeps, but only for a tenant that is making links: a library that has gone quiet would keep its
   * ended rows — token hash, tenant, object key, filename — for as long as the quiet lasted. The Worker's cron calls
   * this so retention follows the clock and not the traffic. The clock is an argument, like everywhere else here, and
   * the statement is the same `sweep` `create` runs.
   */
  async deleteExpired(now: number): Promise<number> {
    const result = await this.db.prepare(FILE_LINK_SQL.sweep).bind(now).run();
    return result.meta.changes;
  }

  /** The link a token hash names, or null when it is unknown or has ended. */
  async find(tokenHash: string, now: number): Promise<FileLink | null> {
    const row = await this.db.prepare(FILE_LINK_SQL.find).bind(tokenHash, now).first<FileLinkRow>();
    if (row === null) return null;
    return { tenantId: row.tenant_id, objectKey: row.object_key, filename: row.filename, expiresAt: row.expires_at };
  }

  /** Delete every link of the tenant, live or not; returns how many went. */
  async deleteForTenant(tenantId: string): Promise<number> {
    const result = await this.db.prepare(FILE_LINK_SQL.deleteForTenant).bind(tenantId).run();
    return result.meta.changes;
  }
}
