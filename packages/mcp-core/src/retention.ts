/**
 * Object retention. The privacy policy promises that copies of files are
 * deleted seven days after they were made, including after a disconnect.
 *
 * `RETENTION_DAYS` is that promise stated once, here, because the mails name it
 * too (`@zmcp/core` re-exports it). Every reference derives from it: the read
 * path, the disconnect path, and the bucket lifecycle rule (which lives outside
 * this repository and must be set to the same number). A second literal `7`
 * anywhere in the code is a second promise waiting to disagree with the first.
 */

import type { ObjectStore, StoredObject } from './env';

/** The policy's number. Changing it is a policy change, not a tuning knob. */
export const RETENTION_DAYS = 7;

export const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** The store lists at most 1000 keys per call; the cap bounds a runaway disconnect. */
export const DELETE_PAGE_SIZE = 1000;
export const DELETE_PAGE_CAP = 100;

/**
 * The object-store namespace a tenant's copies live under. The tenant id is one encoded
 * path segment, so an id containing a separator cannot address another
 * tenant's prefix.
 */
export function tenantNamespace(tenantId: string): string {
  return `tenants/${encodeURIComponent(tenantId)}/pdfs`;
}

/** A list/delete prefix for one namespace, with exactly one trailing slash. */
export function tenantPrefix(namespace: string): string {
  return namespace.endsWith('/') ? namespace : `${namespace}/`;
}

/**
 * Expiry is measured from R2's own `uploaded` timestamp, never from metadata a
 * caller could write. At the boundary the object is expired: an object is kept
 * for at most `RETENTION_MS`, and the policy promises deletion at that instant.
 */
export function isExpired(object: Pick<StoredObject, 'uploaded'>, now: number = Date.now()): boolean {
  return object.uploaded.getTime() <= now - RETENTION_MS;
}

/**
 * A cached read. `head` the object; an expired one is deleted and reported as
 * absent so the caller re-fetches from Zotero. A missing object is a cache miss,
 * not an error.
 */
export async function readCopy(
  bucket: ObjectStore,
  key: string,
  now: number = Date.now(),
): Promise<StoredObject | null> {
  const object = await bucket.head(key);
  if (object === null) return null;
  if (!isExpired(object, now)) return object;
  await bucket.delete(key);
  return null;
}

/**
 * Delete every object under one tenant's namespace. Follows `truncated` to the
 * end of the bucket, at most `DELETE_PAGE_CAP` list pages; a bucket larger than
 * that is logged rather than silently abandoned. Returns the number deleted.
 */
export async function deleteTenantCopies(env: { PDF_BUCKET: ObjectStore }, namespace: string): Promise<number> {
  const prefix = tenantPrefix(namespace);
  let cursor: string | undefined;
  let deleted = 0;

  for (let page = 0; page < DELETE_PAGE_CAP; page += 1) {
    const listed = await env.PDF_BUCKET.list({ prefix, cursor, limit: DELETE_PAGE_SIZE });
    if (listed.objects.length > 0) {
      await env.PDF_BUCKET.delete(listed.objects.map((object) => object.key));
      deleted += listed.objects.length;
    }
    if (!listed.truncated) return deleted;
    if (listed.cursor === undefined) {
      console.warn(`deleteTenantCopies: bucket reported more objects for "${prefix}" with no cursor; stopped.`);
      return deleted;
    }
    cursor = listed.cursor;
  }

  console.warn(
    `deleteTenantCopies: stopped at the ${DELETE_PAGE_CAP}-page cap for "${prefix}" after deleting ${deleted} objects; ` +
      'more may remain.',
  );
  return deleted;
}
