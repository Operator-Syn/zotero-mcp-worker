/**
 * The one request that tells every connected customer the legal pages changed.
 *
 * A deploy is what publishes the pages, so a deploy is what sends the notice: the
 * landing workflow calls this after its smoke test (`.github/workflows/landing.yml`),
 * and nobody has to remember a second step. That is the whole point of it existing
 * as an endpoint rather than as a script a person runs — the step that relies on
 * memory is the step that gets skipped on the week it matters.
 *
 * It lives on this Worker and not in the workflow's shell for one reason: this is
 * the only place that already holds both the database and the Mailjet pair. The
 * deploy token is scoped to `wrangler deploy` on purpose, and widening it so that a
 * workflow could write `email_log` would hand every workflow the ability to write
 * the customer table. `scripts/notify-policy-change.ts` still exists for a run from
 * an operator's machine; this is the path a deploy takes.
 *
 * The credential is `POLICY_NOTICE_TOKEN`, a secret this Worker and the workflow
 * share. It is not a customer credential, it names no tenant, and it is compared
 * without leaking its length or its content. What a holder can do is bounded by
 * the same claim every other message makes: one notice per tenant per
 * `policy:<day>`, so a leaked token can mail somebody once about a day they have
 * already been told about — never twice, and never about a day that did not
 * happen.
 *
 * The version is not decided here. The caller sends the day it just published,
 * read from `LAST_UPDATED` in the pages themselves, so the notice cannot name a
 * day the page does not state.
 */

import { isMailAddress, sendMail } from './mail';
import { longDate } from './mail-templates/policy-updated';

export const POLICY_NOTICE_ROUTE = '/notices/policy';

const VERSION = /^\d{4}-\d{2}-\d{2}$/;
const TEMPLATE = 'policy-updated' as const;

/**
 * Constant-time comparison, so the answer does not leak how much of a guessed
 * token was right. The length is folded in rather than short-circuited.
 */
function sameSecret(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let difference = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    difference |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return difference === 0;
}

function json(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface Recipient {
  email: string;
  tenant_id: string;
}

export async function handlePolicyNotice(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json', Allow: 'POST' },
    });
  }

  // One answer for unset, absent and wrong: whether a token is configured at all
  // is not something an unauthenticated caller gets to learn.
  const expected = env.POLICY_NOTICE_TOKEN ?? '';
  const presented = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (expected === '' || presented === '' || !sameSecret(presented, expected)) {
    return json({ error: 'Unauthorized' }, 401);
  }

  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const version = typeof body === 'object' && body !== null ? (body as { version?: unknown }).version : undefined;
  if (typeof version !== 'string' || !VERSION.test(version)) {
    return json({ error: 'version must be YYYY-MM-DD' }, 400);
  }

  // Whoever the product actually holds an address for and who is actually using
  // it: a notice about an agreement reaches a party to it, not a mailing list.
  const { results: rows } = await env.DB.prepare(
    `SELECT a.email AS email, t.id AS tenant_id
       FROM accounts a JOIN tenants t ON t.account_id = a.id
      WHERE a.email IS NOT NULL AND a.email <> ''
        AND EXISTS (SELECT 1 FROM zotero_credentials z WHERE z.tenant_id = t.id)
      ORDER BY t.id`,
  ).all<Recipient>();

  // The shape check above is not a calendar: `2026-13-45` matches it. The formatter
  // is the authority on whether a day exists, and its refusal is the caller's
  // mistake, not a fault of this Worker.
  let changedOn: string;
  try {
    changedOn = longDate(version);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'not a date' }, 400);
  }

  const key = `policy:${version}`;
  const results: { tenant: string; status: string }[] = [];
  let sent = 0;
  let duplicate = 0;
  let failed = 0;

  for (const row of rows ?? []) {
    const tenantId = String(row.tenant_id);
    const to = String(row.email);

    // A row the product cannot mail is a row to skip loudly, not to crash on: the
    // other customers still get their notice.
    if (!isMailAddress(to)) {
      failed += 1;
      results.push({ tenant: tenantId, status: 'unusable address' });
      console.error(`policy notice: tenant ${tenantId} has no usable address`);
      continue;
    }

    // `sendMail` owns the claim, the one fetch, and the settling — including the
    // rule that a Mailjet `200` with `Status: "error"` is a failure, not a send.
    const outcome = await sendMail(env.DB, env, {
      tenantId,
      to,
      template: TEMPLATE,
      vars: { changedOn },
      idempotencyKey: key,
    });

    if (outcome.status === 'sent') {
      sent += 1;
      results.push({ tenant: tenantId, status: 'sent' });
    } else if (outcome.status === 'duplicate') {
      duplicate += 1;
      results.push({ tenant: tenantId, status: 'duplicate' });
    } else {
      failed += 1;
      results.push({ tenant: tenantId, status: 'failed' });
      console.error(`policy notice: tenant ${tenantId} failed: ${outcome.reason}: ${outcome.error}`);
    }
  }

  return json({ version, key, recipients: results.length, sent, duplicate, failed, results });
}
