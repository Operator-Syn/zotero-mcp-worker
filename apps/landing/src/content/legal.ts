/**
 * The facts the privacy policy and the terms state, in one place, each with the thing in the repository that makes it
 * true. A page may say only what is here or what a test reads from the code; `tests/legal.test.ts` holds the second
 * kind. Nothing in this file is a legal opinion, and none of it has been reviewed by a lawyer.
 */

/** A value the code cannot supply. `scripts/legalReady.ts` refuses a deploy while any field still holds it. */
export const UNSET = '[not set]';

/**
 * Who runs Eisora in law: a person's or a company's name, as it would appear on a contract. Not in the repository
 * anywhere, so the owner fills it. The pages read "Eisora, operated by <this>".
 */
export const OPERATOR_NAME: string = 'Operator Synaciel';

/** Where a person writes about their data or these terms. Self-service account deletion is on the Connect page. */
export const CONTACT_EMAILS: readonly string[] = ['operator.synaciel@gmail.com', 'feilhann@evergarde.syn-forge.com'];

/**
 * The day the text last changed, ISO. Shown on both pages. `tests/legal.test.tsx` fails when a legal source file has a
 * commit dated after it, so a change to the text that leaves this behind does not pass. Kept at 2026-12-25 for the
 * account-deletion copy, the same day the previous code-only policy copy landed.
 */
export const LAST_UPDATED = '2026-12-25';

/**
 * The grace period for self-service account deletion, from `ACCOUNT_DELETION_GRACE_DAYS` in
 * `packages/core/src/account-deletion.ts`. `tests/legal.test.tsx` compares the two.
 */
export const ACCOUNT_DELETION_DAYS = 7;

/**
 * How long a copy of a PDF or a rendered page image stays in the server's own storage (`PDF_BUCKET` in
 * `apps/mcp/wrangler.jsonc`, written by `zotero_download_pdf` and `zotero_pdf_pages`). The owner's decision of
 * 2026-12-20.
 */
export const FILE_COPY_DAYS = 7;

/**
 * Whether something removes those copies after `FILE_COPY_DAYS`. Nothing in the code does: it needs an object
 * lifecycle rule on the bucket, set in Cloudflare. While this is `false` the pages promise a deletion that does not
 * happen, so the deploy gate refuses. Set to `true` on 2026-12-20, when the rule `copies-expire-7-days` (expire objects
 * after 7 days, all prefixes) was added to `zotero-mcp-pdfs` and read back with `wrangler r2 bucket lifecycle list`. The
 * bucket holds only what `zotero_download_pdf` and `zotero_pdf_pages` write (`packages/mcp-core/src/tools.ts`). If the rule is
 * ever removed, set this back to `false`.
 */
export const FILE_EXPIRY_ENFORCED = true;

/**
 * How long a daily database backup stays in the private R2 bucket `eisora-d1-backups`. `.github/workflows/backup.yml`
 * runs `scripts/backup-d1.mjs` every day at 16:17 UTC and uploads one dump under `d1/zotero-mcp-tenants/`. The owner's
 * decision of 2026-12-24, the period `packages/core/docs/13-backups.md` proposed.
 */
export const BACKUP_DAYS = 180;

/**
 * Whether the bucket deletes dumps after `BACKUP_DAYS`. Nothing in the code does: it needs an object lifecycle rule on
 * the bucket, set in Cloudflare. While this is `false` the pages promise a deletion that does not happen, so the deploy
 * gate refuses. Set to `true` on 2026-12-24, when the rule `expire-old-dumps` (prefix `d1/`, expire objects after 180
 * days) was added to `eisora-d1-backups` and read back with `wrangler r2 bucket lifecycle list eisora-d1-backups`. The
 * bucket holds only the three files each run uploads under `d1/` (`scripts/backup-d1.mjs`). If the rule is ever removed,
 * set this back to `false`.
 */
export const BACKUP_EXPIRY_ENFORCED = true;

/**
 * How far back D1 Time Travel keeps restore points for the production database. Cloudflare's plan window is 7 days on
 * Workers Free and 30 days on Workers Paid (https://developers.cloudflare.com/d1/reference/time-travel/). Observed
 * 2026-12-24 UTC: the account holds no Workers Paid subscription, and `wrangler d1 time-travel info zotero-mcp-tenants
 * --timestamp` returned bookmarks back to the database's creation (2026-12-20T08:10Z) and refused every earlier time.
 */
export const TIME_TRAVEL_DAYS = 7;

/**
 * The law the terms are governed by. The owner's decision of 2026-12-20. The privacy page names the Philippine Data
 * Privacy Act of 2012 for the same reason.
 */
export const GOVERNING_LAW = 'the Republic of the Philippines';

/**
 * The two cookies the service sets, and their lifetimes. Source: `apps/auth/src/session.ts`
 * (`CONNECT_SESSION_COOKIE`, `CONNECT_NONCE_COOKIE`, `CONNECT_SESSION_MAX_SECONDS`, `CONNECT_SESSION_IDLE_SECONDS`, `CONNECT_STATE_TTL_SECONDS`).
 * `tests/legal.test.ts` compares these with that file, so a lifetime changed there fails here.
 */
/** `2592000` as `30 days`, `600` as `10 minutes`: the wording is derived from the seconds, so the two cannot disagree. */
const DAY = 24 * 60 * 60;
const lifetimeWords = (seconds: number) => (seconds % DAY === 0 ? `${seconds / DAY} days` : `${seconds / 60} minutes`);

export const COOKIES = [
  {
    name: 'connect_session',
    lifetimeSeconds: 365 * DAY,
    idleSeconds: 30 * DAY,
    lifetime: `${lifetimeWords(365 * DAY)} at most, and ${lifetimeWords(30 * DAY)} after you last use it`,
    purpose: 'Keeps you signed in on the Connect page, so the page can show and change your connection.',
  },
  {
    name: 'connect_nonce',
    lifetimeSeconds: 10 * 60,
    idleSeconds: null,
    lifetime: lifetimeWords(10 * 60),
    purpose: 'Ties a sign-in to the browser that started it, so a sign-in link cannot be finished somewhere else.',
  },
] as const;

interface Facts {
  readonly operator: string;
  readonly contacts: readonly string[];
  readonly expiryEnforced: boolean;
  readonly backupExpiryEnforced: boolean;
}

/** Which facts are still open, by constant name, for a given set of values. Pure, so a test can hand it any set. */
export function openFacts({ operator, contacts, expiryEnforced, backupExpiryEnforced }: Facts): string[] {
  const open: string[] = [];
  if (operator === UNSET || operator.trim() === '') open.push('OPERATOR_NAME');
  if (contacts.length === 0 || contacts.some((address) => address === UNSET || address.trim() === '')) {
    open.push('CONTACT_EMAILS');
  }
  if (!expiryEnforced) open.push('FILE_EXPIRY_ENFORCED');
  if (!backupExpiryEnforced) open.push('BACKUP_EXPIRY_ENFORCED');
  return open;
}

/** The fields still open in this file. Empty means the pages can go out on this count. */
export function unsetFields(): string[] {
  return openFacts({
    operator: OPERATOR_NAME,
    contacts: CONTACT_EMAILS,
    expiryEnforced: FILE_EXPIRY_ENFORCED,
    backupExpiryEnforced: BACKUP_EXPIRY_ENFORCED,
  });
}
