#!/usr/bin/env node
/**
 * Suspend, resume or inspect one tenant, and write the audit row that says an
 * operator did it (issue #149).
 *
 *   bun scripts/tenant-status.mjs suspend --tenant <id> [--note "<sentence>"] [--operator <name>] [--remote]
 *   bun scripts/tenant-status.mjs resume  --tenant <id> --status active|read_only [--operator <name>] [--remote]
 *   bun scripts/tenant-status.mjs show    --tenant <id> [--remote]
 *
 * Local by default. `--remote` is required for anything that is not the local
 * miniflare database, and every run prints which database it touched.
 *
 * SQL owners: `packages/core/migrations/0016_tenant_suspension_note.sql` (the
 * `suspended_at` and `suspended_reason` columns `/connect/state` reads) and
 * `0017_audit_suspension.sql`, which is what makes a `suspended` row storable at
 * all: `0008` and `0012` rebuilt `0007`'s audit table and the newest rebuild's
 * CHECK is the only one in force.
 *
 * `--note` is the sentence the customer reads, overriding the standing default
 * in `/connect/state`. It is not a code: #147 chose a sentence, and what an
 * operator writes here is shown to the person, so it is theirs to write and
 * nothing else in it is interpreted. Omit it and the default stands.
 *
 * Why the values are interpolated rather than bound: `wrangler d1 execute`
 * accepts `--command <literal SQL>` and `--file`, and this wrangler has no
 * `--param`/`--bind` flag, so there is no way to hand D1 a parameter through the
 * CLI. Two guards replace binding. `sqlText()` doubles every single quote, which
 * is SQLite's own escape, so a value can only ever be a string literal. The
 * tenant id is refused unless it matches `[A-Za-z0-9_-]+`, which is narrower
 * than the ids this repository mints, and `--note`/`--operator` are checked for
 * control characters and a length bound, so a hostile value cannot reach the
 * statement at all rather than relying on the escaper alone.
 *
 * The UPDATE and its audit insert go in ONE `--command`, which wrangler sends as
 * one D1 batch: they commit together or not at all. That is the reason this
 * script exists rather than two calls -- a status changed with no audit row, or
 * an audit row with no status change, is the failure this shape rules out. The
 * insert is additionally guarded by `WHERE EXISTS` on the row the UPDATE just
 * produced, so it writes nothing if the UPDATE matched nothing.
 *
 * `meta.changes` is not reported by `d1 execute --json` locally, so "did the
 * UPDATE match a row" is answered by reading the tenant before the batch
 * (refusing early, having written nothing) and by reading it back after, never
 * by trusting an exit code.
 */

import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_CWD = join(ROOT, 'apps', 'mcp'); // wrangler.jsonc resolves from here
// The only D1 this repository binds (apps/mcp/wrangler.jsonc). `--remote` on it
// is the deployed database, which is why the flag is opt-in and printed.
const DATABASE = 'zotero-mcp-tenants';
// The statuses a resume may name, copied from the CHECK in 0001. Never derived
// from the row: a tenant that was `read_only` must not come back writable.
const RESUME_STATUSES = ['active', 'read_only'];
// The note is a sentence shown to the customer, not a code.
const MAX_NOTE = 400;
// Narrower than "anything SQLite accepts": see the header.
const TENANT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const OPERATOR = /^[A-Za-z0-9_.@-]{1,128}$/;

const USAGE = [
  'usage:',
  '  bun scripts/tenant-status.mjs suspend --tenant <id> [--note "<sentence>"] [--operator <name>] [--remote]',
  '  bun scripts/tenant-status.mjs resume  --tenant <id> --status active|read_only [--operator <name>] [--remote]',
  '  bun scripts/tenant-status.mjs show    --tenant <id> [--remote]',
].join('\n');

/**
 * A newline, tab or terminal escape in the note is not a sentence; it is a way to break the line a
 * customer reads or to reach their terminal. Checked by code point rather than a regex because lint
 * refuses a control-character pattern, with reason.
 */
function hasControlCharacter(text) {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const o = { command: null, tenant: null, note: null, status: null, operator: null, remote: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === '--tenant') {
      o.tenant = v;
      i += 1;
    } else if (a === '--note') {
      o.note = v;
      i += 1;
    } else if (a === '--status') {
      o.status = v;
      i += 1;
    } else if (a === '--operator') {
      o.operator = v;
      i += 1;
    } else if (a === '--remote') o.remote = true;
    else if (a.startsWith('--')) fail(`unknown argument ${a}\n${USAGE}`);
    else if (o.command) fail(`unknown argument ${a}\n${USAGE}`);
    else o.command = a;
  }
  if (!o.command) fail(`no subcommand\n${USAGE}`);
  if (!['suspend', 'resume', 'show'].includes(o.command)) fail(`unknown subcommand ${o.command}\n${USAGE}`);
  if (!o.tenant) fail(`--tenant <id> is required\n${USAGE}`);
  if (!TENANT_ID.test(o.tenant)) {
    fail(`tenant id ${JSON.stringify(o.tenant)} is not [A-Za-z0-9_-]+; refusing to build SQL from it`);
  }
  if (o.note !== null) {
    if (o.command !== 'suspend') fail(`--note belongs to suspend, not ${o.command}`);
    if (o.note.trim() === '') fail('--note was empty; omit it to leave the standing default');
    if (o.note.length > MAX_NOTE) fail(`--note is ${o.note.length} characters; the limit is ${MAX_NOTE}`);
    if (hasControlCharacter(o.note)) fail('--note contains a control character; it is printed to a customer');
  }
  if (o.command === 'resume' && !RESUME_STATUSES.includes(o.status)) {
    fail(`--status ${o.status ?? '(none)'} is not one of: ${RESUME_STATUSES.join(', ')}`);
  }
  if (o.status !== null && o.command !== 'resume') fail(`--status belongs to resume, not ${o.command}`);
  if (o.operator !== null && !OPERATOR.test(o.operator)) {
    fail(`--operator ${JSON.stringify(o.operator)} is not [A-Za-z0-9_.@-]+`);
  }
  return o;
}

/** SQLite's own string escape: a doubled quote is the only way out of a literal. */
function sqlText(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function wrangler(args) {
  const r = spawnSync('bunx', ['wrangler', ...args], {
    cwd: WRANGLER_CWD,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) fail(`could not run bunx wrangler: ${r.error.message}`);
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (r.status !== 0) {
    // A CHECK failure here is not a typo in the id: it means the database's
    // audit vocabulary does not carry this action/field yet, and because the
    // batch is atomic the status change went with it. Name the cause, because
    // "constraint failed" reads as a broken command.
    if (/SQLITE_CONSTRAINT|CHECK constraint failed/.test(output)) {
      fail(
        `wrangler ${args.join(' ')} was refused by a CHECK constraint, so the whole batch rolled back.\n` +
          "If the message names audit_events, this database's audit vocabulary has no row for\n" +
          'this action yet: 0017_audit_suspension.sql has to be applied before this script can\n' +
          'suspend or resume (audit_events is rebuilt by 0008 and 0012, so 0007 alone is not\n' +
          `the vocabulary in force).\nwrangler said:\n${output}`,
      );
    }
    fail(`wrangler ${args.join(' ')} exited ${r.status}\n${output}`);
  }
  return output;
}

function parseJson(text) {
  const i = text.search(/[[{]/);
  if (i < 0) fail(`no JSON in wrangler output:\n${text}`);
  return JSON.parse(text.slice(i));
}

/**
 * Run one batch against the chosen database and return the rows of every
 * statement that returned any (D1 answers an array, one entry per statement).
 */
function execute(sql) {
  const out = wrangler(['d1', 'execute', DATABASE, quiet.flag, '--json', '--command', sql]);
  const parsed = parseJson(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function rowsOf(statements, index) {
  const s = statements[index] ?? {};
  if (s.success === false || s.error) fail(`statement ${index + 1} failed: ${JSON.stringify(s.error ?? s)}`);
  return Array.isArray(s.results) ? s.results : [];
}

const opts = parseArgs(process.argv.slice(2));

// The flag is the whole safety story: absent, this touches nothing but the local
// miniflare file; present, it touches the deployed database and says so.
const quiet = {
  flag: opts.remote ? '--remote' : '--local',
  label: opts.remote ? `REMOTE ${DATABASE} (the deployed database)` : 'LOCAL (miniflare, apps/mcp/.wrangler)',
};

const COLUMNS = 'id, status, suspended_at, suspended_reason, boost_until, writes_opt_in';

function readTenant() {
  return rowsOf(execute(`SELECT ${COLUMNS} FROM tenants WHERE id = ${sqlText(opts.tenant)}`), 0)[0] ?? null;
}

function auditCount(action, at) {
  const statements = execute(
    `SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = ${sqlText(opts.tenant)} AND action = ${sqlText(action)} AND at = ${at}`,
  );
  return Number(rowsOf(statements, 0)[0]?.n ?? 0);
}

function printable(value, asInstant = false) {
  if (value === null || value === undefined) return null;
  if (asInstant) return `${value} (${new Date(Number(value)).toISOString()})`;
  return value;
}

function printRow(tenant) {
  const fields = [
    ['id', tenant.id],
    ['status', tenant.status],
    ['suspended_at', printable(tenant.suspended_at, true)],
    ['suspended_reason', tenant.suspended_reason],
    ['boost_until', printable(tenant.boost_until, true)],
    ['writes_opt_in', tenant.writes_opt_in],
  ];
  const width = Math.max(...fields.map(([k]) => k.length));
  console.log(`database: ${quiet.label}`);
  for (const [k, v] of fields) console.log(`  ${k.padEnd(width)}  ${v === null ? '(null)' : v}`);
}

if (opts.command === 'show') {
  const tenant = readTenant();
  if (!tenant) fail(`no tenant with id ${opts.tenant}`);
  printRow(tenant);
  process.exit(0);
}

// Both writes start here. The pre-read is what makes a miss a refusal with
// nothing written, rather than a batch that changes zero rows and exits zero.
const before = readTenant();
if (!before) fail(`no tenant with id ${opts.tenant}; nothing written`);

const at = Date.now();
const id = sqlText(opts.tenant);
const actor = opts.operator === null ? 'NULL' : sqlText(opts.operator);
const note = opts.note === null ? 'NULL' : sqlText(opts.note);

let expected;
let action;
let batch;
if (opts.command === 'suspend') {
  action = 'suspended';
  expected = { status: 'suspended', suspendedAt: at, suspendedReason: opts.note };
  batch = [
    `UPDATE tenants SET status = 'suspended', suspended_at = ${at}, suspended_reason = ${note} WHERE id = ${id}`,
    `INSERT INTO audit_events (tenant_id, actor_kind, actor_id, action, field, at) ` +
      `SELECT ${id}, 'operator', ${actor}, 'suspended', 'status', ${at} ` +
      `WHERE EXISTS (SELECT 1 FROM tenants WHERE id = ${id} AND status = 'suspended' AND suspended_at = ${at})`,
  ];
} else {
  action = 'resumed';
  const status = sqlText(opts.status);
  expected = { status: opts.status, suspendedAt: null, suspendedReason: null };
  batch = [
    `UPDATE tenants SET status = ${status}, suspended_at = NULL, suspended_reason = NULL WHERE id = ${id}`,
    `INSERT INTO audit_events (tenant_id, actor_kind, actor_id, action, field, at) ` +
      `SELECT ${id}, 'operator', ${actor}, 'resumed', 'status', ${at} ` +
      `WHERE EXISTS (SELECT 1 FROM tenants WHERE id = ${id} AND status = ${status} AND suspended_at IS NULL)`,
  ];
}

wrangler(['d1', 'execute', DATABASE, quiet.flag, '--json', '--command', batch.join(';\n')]);

// Read it back: the batch exiting 0 is not evidence that the row it names is the
// row that changed. Checks all three suspension columns and exactly one audit row
// stamped with this run's `at`.
const after = readTenant();
if (!after) fail(`tenant ${opts.tenant} disappeared during the ${opts.command}; the batch should have rolled back`);

const seen = {
  status: after.status,
  suspendedAt: after.suspended_at === null || after.suspended_at === undefined ? null : Number(after.suspended_at),
  suspendedReason: after.suspended_reason ?? null,
};
if (
  seen.status !== expected.status ||
  seen.suspendedAt !== expected.suspendedAt ||
  seen.suspendedReason !== expected.suspendedReason
) {
  fail(`${opts.command} did not land: expected ${JSON.stringify(expected)}, found ${JSON.stringify(seen)}`);
}

const audited = auditCount(action, at);
if (audited !== 1) fail(`expected exactly 1 '${action}' audit row at ${at}, found ${audited}`);

// The reason column is NULL in two different situations and they read differently: a suspension with
// no note falls back to the standing sentence, while a resume clears it.
const reason = seen.suspendedReason ?? (opts.command === 'resume' ? '(cleared)' : '(the standing default)');
console.log(
  `${action} ${opts.tenant}: status=${seen.status} suspended_at=${seen.suspendedAt ?? '(null)'} ` +
    `suspended_reason=${reason}`,
);
console.log(`database: ${quiet.label}`);
console.log(
  `audit: 1 row action=${action} field=status actor_kind=operator at=${at} actor=${opts.operator ?? '(none)'}`,
);
