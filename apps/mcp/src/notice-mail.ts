/**
 * The two in-product notices that also go by email (issue #138): the allowance
 * spent, which is a wall, and the last day of a boost, which is a deadline.
 *
 * The in-product sentence is unconditional and has already been appended by the
 * time this runs; this module only decides whether a spoken notice earns a mail
 * as well, and sends it. The rule is a table, in `docs/15-email.md`: 50, 75 and
 * 90% and the week and three-day boost windows stay in the tool result, and
 * everything that is not a wall or a deadline returns here without a read or a
 * send.
 *
 * It never throws and never changes the tool result: a missing address sends
 * nothing quietly, and any failure is logged and swallowed, because a mail that
 * could not be sent must not cost a customer the answer they asked for. The
 * address is `accounts.email` for the tenant the gate already resolved, never
 * anything a request carried.
 *
 * The `email_log` key reuses the identity `usage_notices` already holds, built
 * from the same constants the notice functions use: `notice:usage:100:<day>` and
 * `notice:boost:86400000:<boostUntil>`. `sendMail` claims it, so crossing the
 * same threshold twice in a cycle is a duplicate with no fetch.
 */

import { BOOST_NOTICE_WINDOWS, type SpokenNotice, USAGE_NOTICE_SPENT, utcDate } from '@zmcp/core';
import { isMailAddress, type MailResult, sendMail } from './mail';
import { longDate } from './mail-templates/policy-updated';

/** The last day of a boost: the smallest window, the one nearest its end. */
const BOOST_LAST_DAY = Math.min(...BOOST_NOTICE_WINDOWS);

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/**
 * An instant as a letter states it: `22 December 2026 at 16:00 UTC`.
 *
 * The in-product sentence prints the charge's own `resetAt`, which is an ISO
 * timestamp because it is data riding a tool result. A mail is a letter, and the
 * same instant has to be readable there: `2026-12-22T16:00:00.000Z` between two
 * words of a sentence is a log line, not a fact a person can act on. One
 * instant, two renderings, chosen by where it is read — never two different
 * moments.
 */
export function letterInstant(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) throw new Error(`letterInstant: not an instant: ${iso}`);
  const hours = String(at.getUTCHours()).padStart(2, '0');
  const minutes = String(at.getUTCMinutes()).padStart(2, '0');
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()} at ${hours}:${minutes} UTC`;
}

export interface NoticeMailInput {
  tenantId: string;
  notice: SpokenNotice;
  /** The charge's `resetAt`, passed through to the allowance mail and never recomputed. */
  resetAt: string;
}

/** The key one threshold of one cycle is claimed under in `email_log`. */
export function noticeMailKey(kind: SpokenNotice['kind'], threshold: number, cycleKey: string): string {
  return `notice:${kind}:${threshold}:${cycleKey}`;
}

async function addressOf(db: D1Database, tenantId: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT a.email AS email FROM accounts a JOIN tenants t ON t.account_id = a.id WHERE t.id = ?1')
    .bind(tenantId)
    .first<{ email: string | null }>();
  const email = row?.email;
  return typeof email === 'string' && isMailAddress(email) ? email : null;
}

/**
 * Mail the notice if it is a wall or a deadline. Resolves to the send result, or
 * null when nothing was due or nothing could be addressed; never rejects.
 */
export async function mailNotice(env: Env, input: NoticeMailInput): Promise<MailResult | null> {
  const { tenantId, notice, resetAt } = input;
  try {
    const spent = notice.kind === 'usage' && notice.threshold === USAGE_NOTICE_SPENT;
    const lastDay = notice.kind === 'boost' && notice.threshold === BOOST_LAST_DAY;
    if (!spent && !lastDay) return null;

    const to = await addressOf(env.DB, tenantId);
    if (to === null) return null;

    const idempotencyKey = noticeMailKey(notice.kind, notice.threshold, notice.cycleKey);
    const result = spent
      ? await sendMail(env.DB, env, {
          tenantId,
          to,
          template: 'allowance-spent',
          vars: { resetAt: letterInstant(resetAt) },
          idempotencyKey,
        })
      : await sendMail(env.DB, env, {
          tenantId,
          to,
          template: 'boost-ending',
          // The day, spelled the way the policy notice spells a day: one fact, one format.
          vars: { endsOn: longDate(utcDate(Number(notice.cycleKey))) },
          idempotencyKey,
        });
    return result;
  } catch (failure) {
    console.error('notice mail: could not send, the tool result goes out unchanged', failure);
    return null;
  }
}
