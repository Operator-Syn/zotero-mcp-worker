#!/usr/bin/env bun
/**
 * Mail every connected customer once when the privacy policy or the terms change.
 *
 *   bun scripts/notify-policy-change.ts            # the day the pages state
 *   bun scripts/notify-policy-change.ts --dry-run
 *   bun scripts/notify-policy-change.ts --remote
 *
 * It runs from the landing deploy (`.github/workflows/landing.yml`), so changing
 * the pages is the whole act: nobody has to remember a second step, and a deploy
 * that did not move the day mails nobody because the key has not changed. That is
 * what makes the trigger safe to be this dumb.
 *
 * The version is `LAST_UPDATED` in `apps/landing/src/content/legal.ts` — the same
 * constant the pages themselves print — so the notice cannot name a day the page
 * does not state. `--version` still exists for backfilling a day that has already
 * been published, and is the only way to disagree with the page.
 *
 * The version is the day the text changed, and it is the idempotency key: the
 * message is claimed in `email_log` as `policy-updated` / `policy:<version>`, so
 * running this twice mails nobody twice and running it next month with a new
 * version mails everybody again. That is the whole reason it exists as a script
 * with a key rather than as a loop somebody runs by hand.
 *
 * Local by default, like `scripts/tenant-status.mjs`: `--remote` is required for
 * anything that is not the local miniflare database, and every run prints which
 * database it touched and who it will write to before it writes.
 *
 * One message covers both legal pages, whichever of them moved: it names the
 * privacy policy and the terms together and points at both, so nothing here has to
 * know which one changed and no summary of the change has to be written.
 *
 * The message is the product's own: it is rendered by the Worker's real template
 * (`apps/mcp/src/mail-templates/policy-updated.ts`), so the notice a customer
 * receives is exactly what the mail test suite renders, not a second copy of the
 * design that drifts.
 *
 * Credentials come from the environment, never a flag, because a flag is a shell
 * history entry: `MAILJET_API_KEY` and `MAILJET_SECRET_KEY`, the same pair the
 * Worker holds as secrets.
 *
 * Recipients are the addresses the product already holds — `accounts.email`, from
 * the customer's own Google sign-in — and only for a tenant that has a key
 * connected. This is a notice about an agreement the customer is party to, not
 * marketing, so it is sent once, it carries no unsubscribe link, and it goes only
 * to people who are actually using the service.
 *
 * A claim is made before the send and settled after it, mirroring `sendMail`:
 * a row that stays `pending` means the run died mid-flight and the send may or
 * may not have happened. The script refuses to resend over a claimed key rather
 * than risk a second copy — clear the row deliberately if a resend is wanted.
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { LAST_UPDATED } from '../apps/landing/src/content/legal';

const ROOT = join(import.meta.dir, '..');
const WRANGLER_CWD = join(ROOT, 'apps', 'mcp');
const DATABASE = 'zotero-mcp-tenants';
const MAILJET_URL = 'https://api.mailjet.com/v3.1/send';
const FROM = { Email: 'notices@eisora.syn-forge.com', Name: 'Eisora' };
const TEMPLATE = 'policy-updated';

type Args = { version: string; remote: boolean; dryRun: boolean; only: string | null; help: boolean };

function parseArgs(argv: string[]): Args {
  const args: Args = {
    version: '',
    remote: false,
    dryRun: false,
    only: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') args.version = argv[++i] ?? '';
    else if (arg === '--only') args.only = argv[++i] ?? null;
    else if (arg === '--remote') args.remote = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else fail(`unknown argument: ${arg}`);
  }
  return args;
}

function fail(message: string): never {
  console.error(`\n${message}\n`);
  process.exit(1);
}

function wrangler(args: string[]): string {
  const r = spawnSync('bunx', ['wrangler', ...args], {
    cwd: WRANGLER_CWD,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) fail(`could not run bunx wrangler: ${r.error.message}`);
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (r.status !== 0) {
    // The one failure worth naming rather than quoting: a local database nobody
    // migrated looks like a broken script, and the answer is to migrate it or to
    // stop pretending this is a local run.
    if (output.includes('no such table')) {
      fail(
        `wrangler ${args.join(' ')} exited ${r.status}\n${output}\n` +
          'The database it reached has no schema. Apply the migrations to the local database, ' +
          'or pass --remote to run against the deployed one.',
      );
    }
    fail(`wrangler ${args.join(' ')} exited ${r.status}\n${output}`);
  }
  return output;
}

/** SQLite's own string escape: a doubled quote is the only way out of a literal. */
function sqlText(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function query(sql: string, remote: boolean): Record<string, unknown>[] {
  const args = ['d1', 'execute', DATABASE, '--json', '--command', sql];
  if (remote) args.push('--remote');
  const text = wrangler(args);
  const start = text.search(/[[{]/);
  if (start < 0) fail(`no JSON in wrangler output:\n${text}`);
  const parsed = JSON.parse(text.slice(start)) as { results?: Record<string, unknown>[] }[];
  const rows: Record<string, unknown>[] = [];
  for (const block of parsed) rows.push(...(block.results ?? []));
  return rows;
}

/** "21 December 2026" — the pages' own spelling, so the mail and the page agree. */
function longDate(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) fail(`--version must be YYYY-MM-DD, not "${iso}"`);
  const [year, month, day] = iso.split('-').map(Number);
  const months = [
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
  ];
  const name = months[(month ?? 0) - 1];
  if (name === undefined || !day || day > 31) fail(`--version is not a real date: ${iso}`);
  return `${day} ${name} ${year}`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'usage: bun scripts/notify-policy-change.ts [--version YYYY-MM-DD] [--only <email>] [--dry-run] [--remote]',
    );
    return;
  }
  // The pages' own constant, so the mail and the page cannot name different days.
  if (!args.version) args.version = LAST_UPDATED;

  const changedOn = longDate(args.version);
  const key = `policy:${args.version}`;
  const apiKey = process.env.MAILJET_API_KEY ?? '';
  const apiSecret = process.env.MAILJET_SECRET_KEY ?? '';
  if (!args.dryRun && (!apiKey || !apiSecret)) {
    fail('MAILJET_API_KEY and MAILJET_SECRET_KEY must be in the environment (a dry run needs neither).');
  }

  // Dynamic so a dry run neither imports nor needs the Worker's module graph when
  // it is only being used to print who would be mailed.
  const { policyUpdated } = await import('../apps/mcp/src/mail-templates/policy-updated');
  const mail = policyUpdated.render({ changedOn });

  const recipients = query(
    `SELECT a.email AS email, t.id AS tenant_id
       FROM accounts a JOIN tenants t ON t.account_id = a.id
      WHERE a.email IS NOT NULL AND a.email <> ''
        AND EXISTS (SELECT 1 FROM zotero_credentials z WHERE z.tenant_id = t.id)
      ORDER BY t.id`,
    args.remote,
  ).filter((row) => (args.only === null ? true : row.email === args.only));

  if (recipients.length === 0) {
    console.log(`no connected customer matches${args.only ? ` --only ${args.only}` : ''}; nothing to do.`);
    return;
  }

  const claimed = new Set(
    query(
      `SELECT tenant_id FROM email_log WHERE template = ${sqlText(TEMPLATE)} AND idempotency_key = ${sqlText(key)}`,
      args.remote,
    ).map((row) => String(row.tenant_id)),
  );

  console.log(`database: ${args.remote ? `remote ${DATABASE}` : `local ${DATABASE}`}`);
  console.log(`message:  ${mail.subject}`);
  console.log(`key:      ${TEMPLATE} / ${key}${args.dryRun ? '   (dry run: nothing is sent or written)' : ''}`);
  console.log(`from:     ${FROM.Name} <${FROM.Email}>\n`);

  for (const row of recipients) {
    const email = String(row.email);
    const tenantId = String(row.tenant_id);

    if (claimed.has(tenantId)) {
      // A claimed key is never sent over. That covers "already sent", "already
      // failed" and "a previous run died mid-flight", and all three mean the same
      // thing here: a person may already have this message, so a second copy is a
      // mistake and clearing the row is the deliberate act.
      console.log(`skip   ${tenantId.padEnd(10)} ${email}  already claimed for ${key}`);
      continue;
    }

    if (args.dryRun) {
      console.log(`would  ${tenantId.padEnd(10)} ${email}`);
      continue;
    }

    const claimedAt = Date.now();
    query(
      `INSERT INTO email_log (tenant_id, template, idempotency_key, recipient, status, created_at)
       VALUES (${sqlText(tenantId)}, ${sqlText(TEMPLATE)}, ${sqlText(key)}, ${sqlText(email)}, 'pending', ${claimedAt})`,
      args.remote,
    );

    const result = await send(apiKey, apiSecret, email, mail);
    const settledAt = Date.now();
    query(
      result.ok
        ? `UPDATE email_log SET status = 'sent', provider_message_id = ${sqlText(result.messageId)}, settled_at = ${settledAt}
            WHERE tenant_id = ${sqlText(tenantId)} AND template = ${sqlText(TEMPLATE)} AND idempotency_key = ${sqlText(key)}`
        : `UPDATE email_log SET status = 'failed', error = ${sqlText(result.error)}, settled_at = ${settledAt}
            WHERE tenant_id = ${sqlText(tenantId)} AND template = ${sqlText(TEMPLATE)} AND idempotency_key = ${sqlText(key)}`,
      args.remote,
    );

    if (result.ok) console.log(`sent   ${tenantId.padEnd(10)} ${email}  ${result.messageId}`);
    else console.log(`FAILED ${tenantId.padEnd(10)} ${email}  ${result.error}`);
  }

  console.log('\nDone. A claimed key is never sent twice; a new policy version is a new key.');
}

type SendResult = { ok: true; messageId: string } | { ok: false; error: string };

async function send(
  apiKey: string,
  apiSecret: string,
  to: string,
  mail: { subject: string; text: string; html: string },
): Promise<SendResult> {
  const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');
  let response: Response;
  try {
    response = await fetch(MAILJET_URL, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        Messages: [
          {
            From: FROM,
            To: [{ Email: to }],
            Subject: mail.subject,
            TextPart: mail.text,
            HTMLPart: mail.html,
          },
        ],
      }),
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }

  // A 200 from Mailjet is an acceptance, not a delivery: only `Status: success` is a send.
  const raw = await response.text();
  if (!response.ok) return { ok: false, error: `HTTP ${response.status}: ${raw.slice(0, 300)}` };
  let body: { Messages?: { Status?: string; To?: { MessageID?: string | number }[] }[] };
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, error: `unreadable answer: ${raw.slice(0, 300)}` };
  }
  const first = body.Messages?.[0];
  if (first?.Status !== 'success') return { ok: false, error: `Mailjet said ${first?.Status ?? 'nothing'}` };
  // Read the id out of the raw text: `JSON.parse` turns a 64-bit id into a double
  // and drops its low digits (`288230419745182900` for a real `...182905`), which
  // is the trap `mail.ts` documents. The parse above is for `Status`; the id must
  // never go through it. A mail that was accepted and cannot be named is a failure
  // to record, not a success with an empty id.
  const messageId = /"MessageID"\s*:\s*"?([0-9]+)"?/.exec(raw)?.[1] ?? '';
  if (!messageId) return { ok: false, error: 'accepted without a MessageID' };
  return { ok: true, messageId };
}

await main();
