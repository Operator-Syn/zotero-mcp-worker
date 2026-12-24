/**
 * The welcome mail, sent from the sign-in (issue #249).
 *
 * It is sent where the account is written, before any Zotero key or tenant
 * exists, because it is the message that tells a person what to do next. The
 * mailer and the copy are `@zmcp/core`'s; this Worker only decides when to call
 * them. `apps/auth/AGENTS.md` and `packages/core/docs/08-mail.md` own the
 * rules.
 *
 * **Once per account, ever, without detecting an insert.** The account upsert is
 * `ON CONFLICT DO UPDATE` and cannot say whether it inserted, so nothing here
 * tries. The claim is the rule: `email_log` is unique on
 * `(tenant_id, template, idempotency_key)`, and this call claims
 * `('account:<id>', 'welcome', 'welcome:<id>')`. The first sign-in owns it; every
 * later sign-in finds it spent, gets `duplicate` and makes no provider call. A
 * failed first attempt keeps the key spent too (one attempt, no retry loop), so
 * a Mailjet outage costs that person their welcome rather than risking two.
 *
 * **The tenant argument is the account.** No tenant exists at sign-in, and the
 * log has no foreign key to one, so the claim names the account under its own
 * `account:` prefix: an account id and a tenant id are different id spaces and
 * the prefix keeps them from ever meeting in the unique index.
 *
 * **A sign-in never fails because of this.** `sendMail` resolves to a result in
 * every case; the `try` below is for the one thing that is not its to promise,
 * a throw from a caller-side bug. The sign-in waits for the call, which is
 * bounded by the mailer's own ten-second deadline.
 */

import { type MailResult, sendMail } from '@zmcp/core';
import { MCP_RESOURCE } from './resource';

export const WELCOME_TEMPLATE = 'welcome' as const;

export type WelcomeEnv = Pick<Env, 'DB' | 'MAILJET_API_KEY' | 'MAILJET_SECRET_KEY'>;

/** The claim a welcome is made under: the account stands in for the tenant that does not exist yet. */
export function welcomeClaim(accountId: number): { tenantId: string; idempotencyKey: string } {
  return { tenantId: `account:${accountId}`, idempotencyKey: `welcome:${accountId}` };
}

export async function sendWelcome(
  env: WelcomeEnv,
  account: { id: number },
  to: string,
  endpoint: string = MCP_RESOURCE,
): Promise<MailResult> {
  try {
    const claim = welcomeClaim(account.id);
    return await sendMail(env.DB, env, {
      tenantId: claim.tenantId,
      to,
      template: WELCOME_TEMPLATE,
      vars: { endpoint },
      idempotencyKey: claim.idempotencyKey,
    });
  } catch {
    console.error('welcome: unexpected error; the sign-in continues');
    return { status: 'failed', reason: 'unavailable', error: 'unexpected error sending the welcome' };
  }
}
