#!/usr/bin/env bun
/**
 * Ask PayPal what became of our own pending donation invoices, and bring D1 into agreement (issue #179).
 *
 *   bun apps/mcp/scripts/reconcile-donations.mjs [--since <ISO date>] [--tenant <id>] [--remote] [--apply]
 *
 * PayPal is the only authority on whether an invoice was paid. For every `pending` row this reads
 * `GET /v2/invoicing/invoices/{id}` (through `src/paypal.ts`, the same credential path the Worker uses)
 * and decides from the answer, one row at a time:
 *
 *   - fully paid (`PAID`, or `MARKED_AS_PAID`, with paid >= total) -> the row becomes `paid`, with
 *     `paid_at` from PayPal's own payment date where it reports one. This is what the script is for.
 *   - `CANCELLED`/`EXPIRED`            -> left to the sweep (`src/donation-expiry.ts` owns that); reported.
 *   - `SENT`/`UNPAID`/`DRAFT`/...      -> still open; reported.
 *   - a 404, an unreadable answer, a status this script has no rule for, or an invoice whose tenant
 *     reference names someone else -> unknown; nothing is changed and the exit code is non-zero.
 *
 * Dry run by default: without `--apply` it prints the plan and writes nothing. Local database by
 * default: `--remote` is the deployed one, and every run names the database it read.
 *
 * It never grants. The boost is the webhook's, and the one write here is `DONATION_INVOICE_SQL.markPaid`,
 * the statement the webhook uses, with its `WHERE status = 'pending'` guard: a concurrent delivery and
 * this script cannot both write. But "the boost already landed" is false in exactly the case this script
 * exists for, a paid invoice whose webhook never arrived. So after marking it lists every newly paid row
 * with no `granted` donation event for that tenant and amount inside the invoice's lifetime, and says
 * plainly that the donor paid and the boost is missing. A human decides: grant by hand, or refund.
 *
 * `donation_events` carries no invoice id, so the match is by tenant, amount and time. Two invoices of one
 * amount cannot both claim the same event: events are handed out one per invoice, oldest first, and
 * invoices already paid take theirs before the rows this run marks.
 *
 * Why values are interpolated rather than bound: `wrangler d1 execute` has no parameter flag. Every id is
 * checked against `ID_PATTERN` and every literal passes through `sqlText()`, as in `scripts/tenant-status.mjs`.
 *
 * Environment (never printed): PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_API_BASE.
 *
 * Exit codes: 0 every row decided (or --help), 1 a row could not be decided or a D1 write failed,
 * 2 refused before reading anything.
 */

import { DONATION_INVOICE_SQL, invoiceTenantId, isFullyPaid } from '@zmcp/core';
import { accessToken, PayPalError, readInvoice } from '../src/paypal.ts';

const DATABASE = 'zotero-mcp-tenants';
const SANDBOX_HOST = 'api-m.sandbox.paypal.com';
const LIVE_HOST = 'api-m.paypal.com';
const TENANT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** PayPal's ids look like `INV2-YQZ5-BAGR-HPCV-ZZWK`. Anything else is never put into SQL. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** A webhook can land a little after the invoice's due date; this much slack is allowed on the window. */
const WINDOW_GRACE_MS = 60 * 60 * 1000;

export const USAGE = `Usage: bun apps/mcp/scripts/reconcile-donations.mjs [options]

Read each pending donation invoice back from PayPal and mark paid the ones PayPal
says are fully paid. Never grants a boost. Prints a plan and writes nothing unless
--apply is given.

Options:
  --since <ISO date>   only rows created at or after this instant
  --tenant <id>        only this tenant's rows
  --remote             the deployed D1 database (${DATABASE}); default is local
  --apply              write. Without it the run is a dry run
  -h, --help           show this help and exit

Environment:
  PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_API_BASE (https://${SANDBOX_HOST} or https://${LIVE_HOST})

Exit codes: 0 every row decided, 1 a row could not be decided, 2 refused.`;

/** Every expected refusal is one of these: one line, no stack trace. */
class Refusal extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'Refusal';
  }
}

/**
 * @typedef {object} ReconcileOptions
 * @property {string[]} [argv]
 * @property {Record<string, string | undefined>} [env]
 * @property {(sql: string) => Promise<Record<string, unknown>[]>} [runSql] one statement in, its rows out
 * @property {() => number} [now]
 */

/**
 * @typedef {object} Row
 * @property {string} invoiceId
 * @property {string} tenantId
 * @property {string} amount
 * @property {number} createdAt
 * @property {number | null} expiresAt
 */

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{help: boolean, apply: boolean, remote: boolean, since: number | null, sinceText: string | null, tenant: string | null}} */
  const options = { help: false, apply: false, remote: false, since: null, sinceText: null, tenant: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Refusal(`${arg} needs a value`);
      index += 1;
      return next;
    };
    switch (arg) {
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '--apply':
        options.apply = true;
        break;
      case '--remote':
        options.remote = true;
        break;
      case '--tenant': {
        const tenant = value();
        if (!TENANT_PATTERN.test(tenant))
          throw new Refusal('--tenant must be [A-Za-z0-9_-]+; refusing to build SQL from it');
        options.tenant = tenant;
        break;
      }
      case '--since': {
        const text = value();
        const parsed = Date.parse(text);
        if (Number.isNaN(parsed)) throw new Refusal(`--since ${JSON.stringify(text)} is not an ISO date`);
        options.since = parsed;
        options.sinceText = text;
        break;
      }
      default:
        throw new Refusal(`unknown option ${arg} (run with --help)`);
    }
  }
  return options;
}

/** SQLite's own string escape: a doubled quote is the only way out of a literal. */
function sqlText(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/**
 * Fill a `?`-placeholder constant from core with literals. Only for core's own statements, which hold no
 * `?` inside a string; numbers must be finite, strings are quoted, null is NULL.
 *
 * @param {string} sql
 * @param {(string | number | null)[]} values
 */
function bindText(sql, values) {
  let index = 0;
  return sql.replace(/\?/g, () => {
    const value = values[index];
    index += 1;
    if (value === null) return 'NULL';
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Refusal('a non-finite number reached a SQL statement');
      return String(value);
    }
    return sqlText(value);
  });
}

/** @param {unknown} value @returns {number | null} */
function asNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * One `wrangler d1 execute --json` call. A failed statement is a refusal, never an empty result.
 *
 * @param {boolean} remote
 * @returns {(sql: string) => Promise<Record<string, unknown>[]>}
 */
function wranglerRunner(remote) {
  return async (sql) => {
    if (typeof Bun === 'undefined') throw new Refusal('this command runs under bun');
    const cwd = new URL('..', import.meta.url).pathname; // apps/mcp, where wrangler.jsonc resolves
    let child;
    try {
      child = Bun.spawn(
        ['bunx', 'wrangler', 'd1', 'execute', DATABASE, remote ? '--remote' : '--local', '--json', '--command', sql],
        { cwd, stdout: 'pipe', stderr: 'pipe' },
      );
    } catch {
      throw new Refusal('could not start wrangler; is it installed for this checkout?');
    }
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) {
      const reason = stderr.trim().split('\n').filter(Boolean).slice(-1)[0] ?? '';
      throw new Refusal(`wrangler d1 execute failed (exit ${code})${reason === '' ? '' : `: ${reason}`}`);
    }
    const start = stdout.search(/[[{]/);
    let parsed;
    try {
      parsed = JSON.parse(stdout.slice(Math.max(start, 0)));
    } catch {
      throw new Refusal('wrangler d1 execute did not answer JSON');
    }
    /** @type {Record<string, unknown>[]} */
    const rows = [];
    for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
      if (entry === null || typeof entry !== 'object') continue;
      if (entry.success === false) throw new Refusal('wrangler d1 execute reported a failed statement');
      if (Array.isArray(entry.results))
        rows.push(...entry.results.filter((row) => row !== null && typeof row === 'object'));
    }
    return rows;
  };
}

/** The same two hosts `donate.mjs` accepts; a typo must not read as a different environment. */
function readBase(raw) {
  if (raw === undefined || raw.trim() === '') throw new Refusal('PAYPAL_API_BASE is not set');
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Refusal('PAYPAL_API_BASE is not a URL');
  }
  if (url.protocol !== 'https:') throw new Refusal('PAYPAL_API_BASE must use https');
  if (url.hostname === LIVE_HOST) return { base: url.origin, live: true };
  if (url.hostname === SANDBOX_HOST) return { base: url.origin, live: false };
  throw new Refusal(`PAYPAL_API_BASE must be https://${SANDBOX_HOST} or https://${LIVE_HOST}`);
}

/** A money string as hundredths-of-a-cent-free comparable text: "2", "2.0", "2.00" all become "2.00". */
function normaliseMoney(value) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value ?? '').trim());
  if (match === null) return null;
  const units = (match[1] ?? '0').replace(/^0+(?=\d)/, '');
  const fraction = (match[2] ?? '').padEnd(2, '0').replace(/0+$/, '').padEnd(2, '0');
  return `${units}.${fraction}`;
}

/** @param {unknown} value @returns {Record<string, unknown> | null} */
function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? /** @type {any} */ (value) : null;
}

/**
 * PayPal's own paid instant: the newest `payment_date` among the payments, as epoch ms, or null.
 * Invoicing v2 nests payments under `payments.transactions`; the webhook sample carries an array. Both are
 * read. A date with no time is taken as UTC midnight.
 *
 * @param {Record<string, unknown>} invoice
 */
export function paidInstantOf(invoice) {
  const payments = invoice.payments;
  const list = Array.isArray(payments)
    ? payments
    : Array.isArray(record(payments)?.transactions)
      ? record(payments).transactions
      : [];
  let newest = null;
  for (const payment of list) {
    const date = record(payment)?.payment_date;
    if (typeof date !== 'string') continue;
    const at = Date.parse(date);
    if (!Number.isNaN(at) && (newest === null || at > newest)) newest = at;
  }
  return newest;
}

/**
 * What PayPal's answer means for one pending row.
 *
 * @param {Record<string, unknown>} invoice
 * @param {Row} row
 * @returns {{kind: 'paid', paidAt: number | null, label: string} | {kind: 'sweep' | 'open' | 'unknown', label: string}}
 */
export function decide(invoice, row) {
  const status = typeof invoice.status === 'string' ? invoice.status.toUpperCase() : '';
  const named = invoiceTenantId(invoice);
  if (named !== null && named !== row.tenantId) {
    return {
      kind: 'unknown',
      label: `PayPal ${status || '?'}, but its tenant reference names ${named}, not ${row.tenantId}`,
    };
  }
  if (status === 'PAID' || status === 'MARKED_AS_PAID') {
    if (!isFullyPaid(invoice)) {
      return { kind: 'open', label: `PayPal ${status}, but not paid in full (paid < total); left pending` };
    }
    return { kind: 'paid', paidAt: paidInstantOf(invoice), label: `PayPal ${status}` };
  }
  if (status === 'CANCELLED' || status === 'CANCELED' || status === 'EXPIRED') {
    return { kind: 'sweep', label: `PayPal ${status}; left to the expiry sweep` };
  }
  if (['SENT', 'UNPAID', 'DRAFT', 'SCHEDULED', 'PAYMENT_PENDING', 'PARTIALLY_PAID'].includes(status)) {
    return { kind: 'open', label: `PayPal ${status}; still open` };
  }
  return {
    kind: 'unknown',
    label: `PayPal answered status ${status === '' ? '(none)' : status}, which this script has no rule for`,
  };
}

/**
 * Which of `candidates` have no `granted` delivery. Events are handed out one per invoice, oldest invoice
 * first, so two invoices of one amount cannot both be satisfied by one delivery.
 *
 * @param {{invoiceId: string, createdAt: number, until: number}[]} invoices every invoice of one tenant and
 *   amount that may have drawn a delivery, already-settled ones included
 * @param {number[]} events `received_at` of the granted deliveries for the same tenant and amount
 * @returns {Set<string>} ids with no delivery
 */
export function unmatched(invoices, events) {
  const free = [...events].sort((a, b) => a - b);
  const missing = new Set();
  for (const invoice of [...invoices].sort(
    (a, b) => a.createdAt - b.createdAt || a.invoiceId.localeCompare(b.invoiceId),
  )) {
    const at = free.findIndex((received) => received >= invoice.createdAt && received <= invoice.until);
    if (at < 0) missing.add(invoice.invoiceId);
    else free.splice(at, 1);
  }
  return missing;
}

/**
 * @param {ReconcileOptions} [options]
 * @returns {Promise<{exitCode: number, stdout: string, stderr: string}>}
 */
export async function runReconcile(options = {}) {
  const argv = options.argv ?? [];
  const env = options.env ?? {};
  const now = options.now ?? (() => Date.now());

  /** @type {string[]} */
  const lines = [];
  const say = (line = '') => lines.push(line);
  const output = () => (lines.length === 0 ? '' : `${lines.join('\n')}\n`);

  try {
    const parsed = parseArgs(argv);
    if (parsed.help) return { exitCode: 0, stdout: `${USAGE}\n`, stderr: '' };

    const runSql = options.runSql ?? wranglerRunner(parsed.remote);
    const { base, live } = readBase(env.PAYPAL_API_BASE);
    for (const name of ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET']) {
      if (typeof env[name] !== 'string' || env[name].trim() === '') throw new Refusal(`${name} is not set`);
    }
    const paypalEnv = /** @type {any} */ ({
      PAYPAL_API_BASE: base,
      PAYPAL_CLIENT_ID: env.PAYPAL_CLIENT_ID,
      PAYPAL_CLIENT_SECRET: env.PAYPAL_CLIENT_SECRET,
    });

    say(
      `database: ${parsed.remote ? `REMOTE ${DATABASE} (the deployed database)` : 'LOCAL (miniflare, apps/mcp/.wrangler)'}`,
    );
    say(`paypal:   ${base} (${live ? 'live' : 'sandbox'})`);
    say(`mode:     ${parsed.apply ? 'APPLY (will write)' : 'DRY RUN (nothing is written; add --apply)'}`);

    /** Rows per status, for the before/after counts. */
    const counts = async () => {
      const rows = await runSql('SELECT status, COUNT(*) AS n FROM donation_invoices GROUP BY status ORDER BY status');
      return rows.map((row) => `${row.status}=${row.n}`).join(' ') || '(no rows)';
    };
    const before = await counts();
    say(`before:   ${before}`);

    const where = [
      "status = 'pending'",
      ...(parsed.since === null ? [] : [`created_at >= ${parsed.since}`]),
      ...(parsed.tenant === null ? [] : [`tenant_id = ${sqlText(parsed.tenant)}`]),
    ].join(' AND ');
    const found = await runSql(
      `SELECT invoice_id, tenant_id, amount, created_at, expires_at FROM donation_invoices WHERE ${where} ORDER BY created_at, invoice_id`,
    );
    /** @type {Row[]} */
    const rows = found.map((row) => ({
      invoiceId: String(row.invoice_id),
      tenantId: String(row.tenant_id),
      amount: String(row.amount),
      createdAt: asNumber(row.created_at) ?? 0,
      expiresAt: asNumber(row.expires_at),
    }));
    say(`pending rows in scope: ${rows.length}`);
    say('');

    const token = rows.length === 0 ? '' : await accessToken(paypalEnv);

    let undecided = 0;
    /** @type {{row: Row, paidAt: number | null}[]} */
    const toMark = [];
    for (const row of rows) {
      const tag = `${row.invoiceId} tenant=${row.tenantId} amount=${row.amount}`;
      if (!ID_PATTERN.test(row.invoiceId) || !TENANT_PATTERN.test(row.tenantId)) {
        undecided += 1;
        say(`UNKNOWN  ${tag}: id is not in the shape this script will put into SQL; changed nothing`);
        continue;
      }
      let invoice;
      try {
        invoice = await readInvoice(paypalEnv, row.invoiceId, token);
      } catch (error) {
        undecided += 1;
        const why =
          error instanceof PayPalError
            ? `${error.message}${error.debugId === null ? '' : ` (debug_id ${error.debugId})`}`
            : 'unexpected failure reading the invoice';
        say(`UNKNOWN  ${tag}: ${why}; changed nothing`);
        continue;
      }
      const verdict = decide(invoice, row);
      if (verdict.kind === 'paid') {
        toMark.push({ row, paidAt: verdict.paidAt });
        const when =
          verdict.paidAt === null
            ? 'paid_at will be NULL: PayPal reported no payment date'
            : `paid_at=${new Date(verdict.paidAt).toISOString()}`;
        say(`PAID     ${tag}: ${verdict.label} -> ${parsed.apply ? 'mark paid' : 'would mark paid'} (${when})`);
      } else if (verdict.kind === 'unknown') {
        undecided += 1;
        say(`UNKNOWN  ${tag}: ${verdict.label}; changed nothing`);
      } else {
        say(`${verdict.kind === 'sweep' ? 'SWEEP   ' : 'OPEN    '} ${tag}: ${verdict.label}; no change`);
      }
    }

    // Write each row on its own, then read it back: a command exiting 0 is not proof the row moved.
    /** @type {{row: Row, paidAt: number | null}[]} */
    const marked = [];
    if (parsed.apply) {
      for (const item of toMark) {
        const tag = `${item.row.invoiceId} tenant=${item.row.tenantId}`;
        try {
          await runSql(bindText(DONATION_INVOICE_SQL.markPaid, [item.paidAt, item.row.invoiceId]));
          const [after] = await runSql(
            `SELECT status, paid_at FROM donation_invoices WHERE invoice_id = ${sqlText(item.row.invoiceId)}`,
          );
          if (after?.status !== 'paid') throw new Refusal(`row reads ${after?.status ?? 'missing'} after the update`);
          if (asNumber(after.paid_at) !== item.paidAt) {
            say(
              `SKIPPED  ${tag}: settled by someone else while this ran (paid_at differs); not counted as marked here`,
            );
          } else {
            marked.push(item);
            say(`MARKED   ${tag}: status=paid`);
          }
        } catch (error) {
          undecided += 1;
          say(
            `FAILED   ${tag}: ${error instanceof Refusal ? error.message : 'D1 write failed'}; the row may still be pending`,
          );
        }
      }
    }

    // Who paid and has no boost. In a dry run this is the prediction for the rows it would mark.
    const subject = parsed.apply ? marked : toMark;
    /** @type {{row: Row, paidAt: number | null}[]} */
    const lost = [];
    try {
      const groups = new Map();
      for (const item of subject) {
        const key = `${item.row.tenantId}\u0000${normaliseMoney(item.row.amount)}`;
        groups.set(key, [...(groups.get(key) ?? []), item]);
      }
      for (const items of groups.values()) {
        const { tenantId, amount } = items[0].row;
        const ours = new Set(items.map((item) => item.row.invoiceId));
        const settled = await runSql(
          `SELECT invoice_id, amount, created_at, expires_at, paid_at FROM donation_invoices WHERE tenant_id = ${sqlText(tenantId)} AND status IN ('paid', 'reversed')`,
        );
        const events = await runSql(
          `SELECT amount, received_at FROM donation_events WHERE tenant_id = ${sqlText(tenantId)} AND outcome = 'granted'`,
        );
        const wanted = normaliseMoney(amount);
        const received = events
          .filter((event) => normaliseMoney(event.amount) === wanted)
          .map((event) => asNumber(event.received_at) ?? 0);
        /** The invoice's lifetime ends at its due instant or PayPal's paid instant, whichever is later; now if neither is known. */
        const lifetimeEnd = (/** @type {number | null} */ expiresAt, /** @type {number | null} */ paidAt) =>
          (expiresAt === null && paidAt === null ? now() : Math.max(expiresAt ?? 0, paidAt ?? 0)) + WINDOW_GRACE_MS;
        /** @type {{invoiceId: string, createdAt: number, until: number}[]} */
        const invoices = settled
          .filter((row) => normaliseMoney(row.amount) === wanted && !ours.has(String(row.invoice_id)))
          .map((row) => ({
            invoiceId: String(row.invoice_id),
            createdAt: asNumber(row.created_at) ?? 0,
            until: lifetimeEnd(asNumber(row.expires_at), asNumber(row.paid_at)),
          }));
        for (const item of items) {
          invoices.push({
            invoiceId: item.row.invoiceId,
            createdAt: item.row.createdAt,
            until: lifetimeEnd(item.row.expiresAt, item.paidAt),
          });
        }
        const missing = unmatched(invoices, received);
        for (const item of items) if (missing.has(item.row.invoiceId)) lost.push(item);
      }
    } catch (error) {
      undecided += 1;
      say('');
      say(
        `FAILED   could not check donation_events (${error instanceof Refusal ? error.message : 'D1 read failed'}); the missing-boost list below is NOT reliable`,
      );
    }

    say('');
    if (lost.length > 0) {
      say(
        `!! ${lost.length} ${parsed.apply ? 'row(s) just marked paid have' : 'row(s) that would be marked paid have'} NO granted donation event:`,
      );
      for (const { row } of lost) {
        say(
          `!!  ${row.invoiceId}  tenant=${row.tenantId}  amount=${row.amount}: the donor paid and the boost is MISSING. ` +
            'This script does not grant. Decide: grant by hand, or refund out of band.',
        );
      }
      say('');
    } else if (subject.length > 0) {
      say(
        `every ${parsed.apply ? 'newly marked' : 'to-be-marked'} row has a matching granted delivery; no missing boosts.`,
      );
      say('');
    }

    const after = parsed.apply ? await counts() : '(unchanged: dry run)';
    say(`before:   ${before}`);
    say(`after:    ${after}`);
    say(
      `summary:  ${rows.length} read, ${toMark.length} paid at PayPal, ${parsed.apply ? marked.length : 0} marked, ${undecided} undecided`,
    );
    return {
      exitCode: undecided > 0 ? 1 : 0,
      stdout: output(),
      stderr: undecided > 0 ? 'reconcile-donations: some rows could not be decided; see UNKNOWN/FAILED above.\n' : '',
    };
  } catch (error) {
    if (error instanceof Refusal)
      return { exitCode: 2, stdout: output(), stderr: `reconcile-donations: ${error.message}\n` };
    if (error instanceof PayPalError) {
      return { exitCode: 1, stdout: output(), stderr: `reconcile-donations: ${error.message}; nothing was written.\n` };
    }
    return {
      exitCode: 1,
      stdout: output(),
      stderr: 'reconcile-donations: unexpected failure; check D1 and PayPal before retrying.\n',
    };
  }
}

if (typeof Bun !== 'undefined' && import.meta.main) {
  const result = await runReconcile({ argv: process.argv.slice(2), env: process.env });
  if (result.stdout !== '') process.stdout.write(result.stdout);
  if (result.stderr !== '') process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
