#!/usr/bin/env bun
/**
 * Admit one tenant to the beta, one at a time.
 *
 *   bun apps/mcp/scripts/admit.mjs --tenant alice@example.com --note "beta invite"
 *   bun apps/mcp/scripts/admit.mjs --tenant acct_42
 *
 * Admission is the operator's allow-list (issue #30): a tenant without a row in
 * `tenant_admissions` signs in and uses nothing. This command writes that row
 * to the deployed D1 database; it is the only way one is made after the
 * migration's backfill. There is no `--all`, no file of tenants and no loop: one
 * invocation is one decision about one person.
 *
 * `--tenant` takes the tenant id (`acct_<n>` for a signed-in account) or the
 * address on `accounts.email`. An address is resolved through `accounts`; an
 * address naming two accounts, or an id naming no tenant, is refused with the
 * candidates rather than guessed at. An address whose account has no tenant row
 * yet is admitted under the id first sign-in will create (`acct_<account id>`),
 * because that is the same deterministic mapping `ensureTenant` uses.
 *
 * The database is reached with `bunx wrangler d1 execute zotero-mcp-tenants
 * --remote`, the one command the repository's documentation already uses for a
 * production read or write. No other script in `apps/mcp/scripts` talks to D1
 * (provision-tenant.mjs prints SQL for a human to apply), so this is the
 * smallest mechanism that does not add a dependency.
 *
 * What it prints, in order: the tenant and its id, whether it was already
 * admitted (and by whom, when, if so), and once the sentence the operator
 * should send the person — the other half of "told before pasting", because
 * there is no UI that says it yet.
 *
 * Exit codes: 0 success or --help, 2 refused, 1 unexpected failure.
 */

const DATABASE = 'zotero-mcp-tenants';
const TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EMAIL_PATTERN = /^[^@\s'"]+@[^@\s'"]+$/;
const EMAIL_MAX_LENGTH = 254;
const OPERATOR_MAX_LENGTH = 64;

export const USAGE = `Usage: bun apps/mcp/scripts/admit.mjs --tenant <id or email> [--note <text>]

Admit one tenant to the beta by writing one row to tenant_admissions in the
deployed D1 database (${DATABASE}), through:

  bunx wrangler d1 execute ${DATABASE} --remote --command <sql>

Admission is an allow-list, not a term: nothing expires and nothing is paid.

Required:
  --tenant <id or email>  the tenant id (acct_<n>) or the account's email
                          address. An address is resolved through accounts; an
                          ambiguous or unknown match is refused with the
                          candidates, never guessed.

Options:
  --note <text>           why this tenant was admitted; stored with the row
  -h, --help              show this help and exit

Environment:
  ADMIT_BY                the operator label stored in admitted_by
                          (default: $USER, then "operator")

What it prints: the tenant and its id, whether it was already admitted (a second
run keeps the first decision), and once the paragraph to send the person.

Exit codes: 0 success or --help, 2 refused, 1 unexpected failure.`;

/** Every expected refusal is one of these: one line, no stack trace. */
class Refusal extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'Refusal';
  }
}

/**
 * @typedef {object} AdmitOptions
 * @property {string[]} [argv]
 * @property {Record<string, string | undefined>} [env]
 * @property {(sql: string) => Promise<Record<string, unknown>[]>} [runSql]
 * @property {() => number} [now]
 */

/**
 * @typedef {object} AdmitResult
 * @property {number} exitCode
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @param {string[]} argv
 * @returns {{help: boolean, tenant?: string, note?: string}}
 */
function parseArgs(argv) {
  /** @type {{help: boolean, tenant?: string, note?: string}} */
  const options = { help: false };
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
      case '--tenant':
        options.tenant = value();
        break;
      case '--note':
        options.note = value();
        break;
      default:
        throw new Refusal(`unknown option ${arg} (run with --help)`);
    }
  }
  return options;
}

/** @param {string | undefined} value @param {string} flag @returns {string} */
function required(value, flag) {
  if (value === undefined || value.trim() === '') throw new Refusal(`${flag} is required`);
  return value.trim();
}

/** SQLite string literal: double every quote, nothing else is special. */
function sqlText(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/** @param {Record<string, unknown>} row @param {string} field @returns {string | null} */
function text(row, field) {
  const value = row[field];
  return typeof value === 'string' && value !== '' ? value : null;
}

/** @param {Record<string, unknown>} row @param {string} field @returns {number | null} */
function number(row, field) {
  const value = row[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * One `wrangler d1 execute --remote --json` call. The output is either an array
 * of `{results, success, meta}` (one entry per statement) or a bare object; both
 * shapes are read, and a failed statement is a refusal rather than a silent
 * empty result.
 *
 * @param {string} sql
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function wranglerRun(sql) {
  if (typeof Bun === 'undefined') throw new Refusal('this command runs under bun');
  let process_;
  try {
    process_ = Bun.spawn(['bunx', 'wrangler', 'd1', 'execute', DATABASE, '--remote', '--command', sql, '--json'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
  } catch {
    throw new Refusal('could not start wrangler; is it installed for this checkout?');
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(process_.stdout).text(),
    new Response(process_.stderr).text(),
    process_.exited,
  ]);
  if (code !== 0) {
    const reason =
      stderr
        .trim()
        .split('\n')
        .filter((line) => line.trim() !== '')
        .slice(-1)[0] ?? '';
    throw new Refusal(`wrangler d1 execute failed (exit ${code})${reason === '' ? '' : `: ${reason}`}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Refusal('wrangler d1 execute did not answer JSON; nothing was written');
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  /** @type {Record<string, unknown>[]} */
  const rows = [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue;
    if (/** @type {{success?: unknown}} */ (entry).success === false) {
      throw new Refusal('wrangler d1 execute reported a failed statement; nothing was written');
    }
    const results = /** @type {{results?: unknown}} */ (entry).results;
    if (Array.isArray(results)) {
      for (const row of results) {
        if (row !== null && typeof row === 'object') rows.push(/** @type {Record<string, unknown>} */ (row));
      }
    }
  }
  return rows;
}

/**
 * The id a person's first sign-in creates. `ensureTenant` in
 * `apps/mcp/src/connect.ts` is the writer of that mapping; this is its one
 * reader, and it exists so an operator can admit someone before they connect.
 *
 * @param {number} accountId
 * @returns {string}
 */
function tenantIdForAccount(accountId) {
  return `acct_${accountId}`;
}

/**
 * Resolve `--tenant` to one tenant id, or refuse naming every candidate. A
 * refusal lists; it never picks.
 *
 * @param {string} target
 * @param {(sql: string) => Promise<Record<string, unknown>[]>} runSql
 * @returns {Promise<{tenantId: string, accountId: number | null, email: string | null, created: boolean}>}
 */
async function resolveTenant(target, runSql) {
  if (TENANT_ID_PATTERN.test(target)) {
    const rows = await runSql(`SELECT id FROM tenants WHERE id = ${sqlText(target)}`);
    const id = rows.length === 0 ? null : text(rows[0], 'id');
    if (id === null) throw new Refusal(`no tenant has the id ${target}; check it or pass the account's email`);
    return { tenantId: id, accountId: null, email: null, created: false };
  }

  const email = target.trim();
  if (email.length > EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(email)) {
    throw new Refusal(
      '--tenant must be a tenant id of 1-64 [A-Za-z0-9_-] characters starting alphanumeric, or an email address',
    );
  }

  const rows = await runSql(
    `SELECT a.id AS account_id, a.email AS email, t.id AS tenant_id
       FROM accounts a
       LEFT JOIN tenants t ON t.account_id = a.id
      WHERE lower(a.email) = lower(${sqlText(email)})`,
  );
  if (rows.length === 0) throw new Refusal(`no account has the email ${email}; nothing was written`);

  const accounts = [...new Set(rows.map((row) => String(number(row, 'account_id'))))];
  if (accounts.length > 1) {
    throw new Refusal(
      `${email} names ${accounts.length} accounts (ids ${accounts.join(', ')}); pass one tenant id instead`,
    );
  }
  const accountId = Number(accounts[0]);

  const tenantIds = [...new Set(rows.map((row) => text(row, 'tenant_id')).filter((id) => id !== null))];
  if (tenantIds.length > 1) {
    throw new Refusal(
      `account ${accountId} has ${tenantIds.length} tenants (${tenantIds.join(', ')}); pass one tenant id instead`,
    );
  }
  if (tenantIds.length === 1) return { tenantId: tenantIds[0], accountId, email, created: false };
  return { tenantId: tenantIdForAccount(accountId), accountId, email, created: true };
}

/** The paragraph the operator sends, with the four promises the beta makes. */
export const DISCLOSURE =
  'Your Zotero key is stored encrypted and its permissions are recorded. Your account email is kept, and copies ' +
  'of files are deleted seven days after they are made, including after you disconnect.';

/** @param {Record<string, string | undefined>} env @returns {string} */
function operatorLabel(env) {
  const raw = env.ADMIT_BY ?? env.USER ?? 'operator';
  const label = String(raw).trim();
  if (label === '') throw new Refusal('ADMIT_BY is empty; unset it or give a label');
  for (const character of label) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) throw new Refusal('ADMIT_BY must not contain control characters');
  }
  if (label.length > OPERATOR_MAX_LENGTH)
    throw new Refusal(`ADMIT_BY must be at most ${OPERATOR_MAX_LENGTH} characters`);
  return label;
}

/**
 * @param {AdmitOptions} [options]
 * @returns {Promise<AdmitResult>}
 */
export async function runAdmit(options = {}) {
  const argv = options.argv ?? [];
  const env = options.env ?? {};
  const runSql = options.runSql ?? wranglerRun;
  const now = options.now ?? (() => Date.now());

  /** @type {string[]} */
  const lines = [];
  const output = () => (lines.length === 0 ? '' : `${lines.join('\n')}\n`);

  try {
    const parsed = parseArgs(argv);
    if (parsed.help) return { exitCode: 0, stdout: `${USAGE}\n`, stderr: '' };

    const target = required(parsed.tenant, '--tenant');
    const by = operatorLabel(env);
    const resolved = await resolveTenant(target, runSql);

    const existing = await runSql(
      `SELECT admitted_at, admitted_by FROM tenant_admissions WHERE tenant_id = ${sqlText(resolved.tenantId)}`,
    );
    const alreadyAdmitted = existing.length > 0;

    let admittedAt = existing.length > 0 ? number(existing[0], 'admitted_at') : null;
    let admittedBy = existing.length > 0 ? text(existing[0], 'admitted_by') : null;

    if (!alreadyAdmitted) {
      const at = now();
      await runSql(
        `INSERT INTO tenant_admissions (tenant_id, admitted_at, admitted_by, note)
         VALUES (${sqlText(resolved.tenantId)}, ${at}, ${sqlText(by)}, ${
           parsed.note === undefined ? 'NULL' : sqlText(parsed.note)
         })
         ON CONFLICT (tenant_id) DO NOTHING`,
      );
      // Read back rather than assume: a concurrent run may have won the insert,
      // and its row is the decision that stands.
      const stored = await runSql(
        `SELECT admitted_at, admitted_by FROM tenant_admissions WHERE tenant_id = ${sqlText(resolved.tenantId)}`,
      );
      if (stored.length === 0) throw new Refusal('the admission row was not written; nothing changed');
      admittedAt = number(stored[0], 'admitted_at');
      admittedBy = text(stored[0], 'admitted_by');
    }

    lines.push(`Tenant: ${resolved.tenantId}`);
    if (resolved.email !== null) lines.push(`Account: ${resolved.accountId} (${resolved.email})`);
    if (resolved.created) lines.push('Note: no tenant row existed yet; admitted under the id first sign-in creates.');
    lines.push(`Already admitted: ${alreadyAdmitted ? 'yes' : 'no'}`);
    if (alreadyAdmitted) {
      lines.push(`First decision: ${admittedBy ?? 'unknown'} at ${new Date(admittedAt ?? 0).toISOString()}`);
    }
    lines.push('');
    lines.push('Send this to them:');
    lines.push(DISCLOSURE);

    return { exitCode: 0, stdout: output(), stderr: '' };
  } catch (error) {
    if (error instanceof Refusal) {
      return { exitCode: 2, stdout: output(), stderr: `admit: ${error.message}\n` };
    }
    return { exitCode: 1, stdout: output(), stderr: 'admit: unexpected failure; check D1 before retrying.\n' };
  }
}

if (typeof Bun !== 'undefined' && import.meta.main) {
  const result = await runAdmit({ argv: process.argv.slice(2), env: process.env });
  if (result.stdout !== '') process.stdout.write(result.stdout);
  if (result.stderr !== '') process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
