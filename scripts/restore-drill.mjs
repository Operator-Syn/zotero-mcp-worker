#!/usr/bin/env node
/**
 * Prove a dump restores: import it into a scratch D1 database and compare the
 * copy with production, read-only on the production side.
 *
 *   bun scripts/restore-drill.mjs --dump <path> [--target NAME] [--drop]
 *
 * This script never writes production. Production recovery is Time Travel; see
 * packages/core/docs/13-backups.md. Needs CLOUDFLARE_API_TOKEN and
 * CLOUDFLARE_ACCOUNT_ID (or a wrangler login). Plain Node ESM, no dependencies.
 *
 * Exit 0: the copy matches. Exit 1: any mismatch or failed step. Exit 2: the
 * target is production.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_CWD = join(ROOT, 'apps', 'mcp');
const PROD_NAME = 'zotero-mcp-tenants';
const PROD_ID = (readFileSync(join(WRANGLER_CWD, 'wrangler.jsonc'), 'utf8').match(
  /"database_id"\s*:\s*"([0-9a-f-]{36})"/,
) ?? [])[1];
const COUNT_TABLES = [
  'accounts',
  'tenants',
  'zotero_credentials',
  'usage_daily',
  'usage_rate',
  'audit_events',
  'donation_events',
  'd1_migrations',
];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function parseArgs(argv) {
  const o = { dump: undefined, target: 'eisora-backup-drill', drop: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--drop') o.drop = true;
    else if (a === '--dump' || a === '--target') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) fail(`${a} needs a value`);
      if (a === '--dump') o.dump = resolve(v);
      else o.target = v;
    } else fail(`unknown argument ${a}\nusage: bun scripts/restore-drill.mjs --dump <path> [--target NAME] [--drop]`);
  }
  if (!o.dump) fail('--dump <path> is required');
  return o;
}

const opts = parseArgs(process.argv.slice(2));

// Hard guard, before any network call or file read.
function refuseProduction(why) {
  fail(
    `REFUSED: ${why}. This script never writes production. ` +
      'Production recovery is D1 Time Travel; see packages/core/docs/13-backups.md.',
    2,
  );
}
if (opts.target === PROD_NAME) refuseProduction(`target is the production database ${PROD_NAME}`);
if (PROD_ID && opts.target.toLowerCase() === PROD_ID) refuseProduction('target is the production database id');

function wrangler(args, { allowFail = false } = {}) {
  const r = spawnSync('bunx', ['wrangler', ...args], {
    cwd: WRANGLER_CWD,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) fail(`could not run bunx wrangler: ${r.error.message}`);
  if (r.status !== 0 && !allowFail) fail(`wrangler ${args.join(' ')} exited ${r.status}\n${r.stdout}${r.stderr}`);
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function parseJson(text) {
  const i = text.search(/[[{]/);
  if (i < 0) fail(`no JSON in wrangler output:\n${text}`);
  return JSON.parse(text.slice(i));
}

if (!existsSync(opts.dump)) fail(`dump not found: ${opts.dump}`);
const dumpBytes = statSync(opts.dump).size;
const dumpSha = createHash('sha256').update(readFileSync(opts.dump)).digest('hex');
const exportedAt = statSync(opts.dump).mtime.toISOString(); // the dump file's own mtime
const sidecar = (ext) => `${opts.dump.replace(/\.sql$/, '')}.${ext}`;
if (existsSync(sidecar('sha256'))) {
  const recorded = readFileSync(sidecar('sha256'), 'utf8').trim().split(/\s+/)[0];
  if (recorded !== dumpSha) fail(`dump sha256 ${dumpSha} does not match ${sidecar('sha256')} (${recorded})`);
}
const bookmark = existsSync(sidecar('bookmark')) ? readFileSync(sidecar('bookmark'), 'utf8').trim() : undefined;

// Resolve the target: a drill into a database that already holds data proves
// nothing, so an existing target is deleted and rebuilt from the dump alone.
const list = parseJson(wrangler(['d1', 'list', '--json']).stdout);
let found = list.find((d) => d.name === opts.target);
if (found && found.uuid === PROD_ID) refuseProduction('target resolves to the production database id');
let createdAt;
let targetId;
if (found) {
  console.log(`target ${opts.target} exists (${found.uuid}); deleting it so the drill starts from an empty database`);
  wrangler(['d1', 'delete', opts.target, '-y']);
  found = undefined;
}
if (!found) {
  const out = wrangler(['d1', 'create', opts.target]);
  createdAt = new Date().toISOString();
  targetId = (`${out.stdout}${out.stderr}`.match(UUID) ?? [])[0];
  if (!targetId) fail(`could not find the new database uuid in:\n${out.stdout}${out.stderr}`);
  if (targetId === PROD_ID) refuseProduction('new target has the production id');
  console.log(`created ${opts.target} (${targetId})`);
} else {
  console.log(`target ${opts.target} already exists (${targetId}); importing into it`);
}

wrangler(['d1', 'execute', opts.target, '--remote', `--file=${opts.dump}`, '-y']);
const importedAt = new Date().toISOString();
console.log(`imported ${opts.dump} into ${opts.target}`);

// Three queries, not one compound SELECT: D1 rejects a UNION ALL of this many
// terms ("too many terms in compound SELECT"), and scalar subqueries in one
// SELECT are the shape it accepts.
const COUNT_QUERY = `SELECT ${COUNT_TABLES.map((t) => `(SELECT COUNT(*) FROM ${t}) AS ${t}`).join(', ')}`;
const CRED_QUERY = `SELECT tenant_id, zotero_user_id, ciphertext, iv,
  CAST(key_version AS TEXT) AS key_version, created_at
  FROM zotero_credentials`;
const GATE_QUERY = `SELECT CAST(a.id AS TEXT) AS account_id, t.id AS tenant_id, t.status AS status,
  CAST((SELECT COUNT(*) FROM zotero_credentials c WHERE c.tenant_id = t.id AND c.revoked_at IS NULL) AS TEXT) AS active_credentials,
  CAST((SELECT COALESCE(SUM(u.weight), 0) FROM usage_daily u WHERE u.tenant_id = t.id) AS TEXT) AS usage_weight
  FROM accounts a JOIN tenants t ON t.account_id = a.id`;

function rows(database, query) {
  const out = wrangler(['d1', 'execute', database, '--remote', '--json', '--command', query]);
  const parsed = parseJson(out.stdout);
  const first = Array.isArray(parsed) ? parsed[0]?.results : parsed?.results;
  if (!Array.isArray(first)) fail(`no result rows from ${database}`);
  return first;
}

function read(database) {
  const countRow = rows(database, COUNT_QUERY)[0] ?? {};
  const counts = {};
  for (const t of COUNT_TABLES) counts[t] = Number(countRow[t] ?? 0);
  const creds = rows(database, CRED_QUERY)
    .map((r) => [r.tenant_id, r.zotero_user_id, r.ciphertext, r.iv, r.key_version, r.created_at].join('|'))
    .sort();
  const gate = rows(database, GATE_QUERY)
    .map(
      (r) =>
        `account=${r.account_id} tenant=${r.tenant_id} status=${r.status} active_credentials=${r.active_credentials} usage_weight=${r.usage_weight}`,
    )
    .sort();
  const fingerprint = createHash('sha256').update(creds.join('\n')).digest('hex');
  return { counts, fingerprint, credentialRows: creds.length, gate };
}

const prod = read(PROD_NAME);
const copy = read(opts.target);
const verifiedAt = new Date().toISOString();

const mismatches = [];
console.log(`\n${'check'.padEnd(34)}${'production'.padEnd(68)}restored copy`);
function row(label, a, b) {
  console.log(`${label.padEnd(34)}${String(a).padEnd(68)}${b}${a === b ? '' : '   <-- differs'}`);
  if (a !== b) mismatches.push(`MISMATCH ${label}: production=${a} copy=${b}`);
}
for (const t of COUNT_TABLES) row(`count ${t}`, String(prod.counts[t]), String(copy.counts[t]));
row('credential rows', String(prod.credentialRows), String(copy.credentialRows));
row('credential sha256', prod.fingerprint, copy.fingerprint);
row('gate read', prod.gate.join('; ') || '(none)', copy.gate.join('; ') || '(none)');

const md = [
  '',
  '```markdown',
  `## Restore drill ${verifiedAt}`,
  '',
  `- exported (dump mtime): ${exportedAt}`,
  `- target created: ${createdAt ?? '(already existed)'} (${opts.target}, ${targetId})`,
  `- imported: ${importedAt}`,
  `- verified: ${verifiedAt}`,
  `- dump: ${opts.dump}, ${dumpBytes} bytes, sha256 ${dumpSha}`,
  `- time travel bookmark: ${bookmark ?? '(no .bookmark beside the dump)'}`,
  `- result: ${mismatches.length ? `${mismatches.length} mismatch(es)` : 'restored copy matches production'}`,
  '',
  '| check | production | restored copy |',
  '| --- | --- | --- |',
  ...COUNT_TABLES.map((t) => `| count ${t} | ${prod.counts[t]} | ${copy.counts[t]} |`),
  `| credential rows | ${prod.credentialRows} | ${copy.credentialRows} |`,
  `| credential sha256 | ${prod.fingerprint} | ${copy.fingerprint} |`,
  `| gate read | ${prod.gate.join('; ') || '(none)'} | ${copy.gate.join('; ') || '(none)'} |`,
  '```',
];
console.log(md.join('\n'));

if (opts.drop) {
  wrangler(['d1', 'delete', opts.target, '-y']);
  console.log(`dropped ${opts.target} (--drop)`);
} else {
  console.log(`kept ${opts.target}; delete it with: bunx wrangler d1 delete ${opts.target} -y (from apps/mcp)`);
}

if (mismatches.length) {
  for (const m of mismatches) console.error(m);
  process.exit(1);
}
console.log('restored copy matches production');
