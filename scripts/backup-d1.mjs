#!/usr/bin/env node
/**
 * Back up the production D1 database: a verified SQL dump, its sha256, the
 * Time Travel bookmark taken in the same run, and (unless --no-upload) a copy of
 * all three in the private R2 bucket `eisora-d1-backups`.
 *
 *   bun scripts/backup-d1.mjs [--out DIR] [--database NAME] [--no-upload]
 *
 * Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment (CI
 * passes them from the mcp-production environment). Plain Node ESM, no
 * dependencies. Owner of the rules: packages/core/docs/13-backups.md.
 *
 * Every failure exits non-zero: a backup that quietly produced nothing is the
 * worst outcome, so a missing, tiny or schema-less dump fails the run.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_CWD = join(ROOT, 'apps', 'mcp'); // wrangler.jsonc resolves from here
const BUCKET = 'eisora-d1-backups';
const MIN_BYTES = 2048;
const MIN_TABLES = 9;

const ts = new Date()
  .toISOString()
  .replace(/[-:]/g, '')
  .replace(/\.\d+Z$/, 'Z');

function parseArgs(argv) {
  const opts = { out: join(tmpdir(), 'eisora-d1-backups', ts), database: 'zotero-mcp-tenants', upload: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-upload') opts.upload = false;
    else if (a === '--out' || a === '--database') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) fail(`${a} needs a value`);
      if (a === '--out') opts.out = resolve(v);
      else opts.database = v;
    } else fail(`unknown argument ${a}\nusage: bun scripts/backup-d1.mjs [--out DIR] [--database NAME] [--no-upload]`);
  }
  return opts;
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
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
    // A token scoped for `wrangler deploy` has neither permission this backup
    // needs, and wrangler reports that as a bare authentication error. Say what
    // is missing: on a scheduled job "authentication error" reads as an outage.
    if (/Authentication error|code: 10000/.test(output)) {
      fail(
        `wrangler ${args.join(' ')} was refused for lack of permission.\n` +
          'The API token needs: Account -> D1 -> Edit (the export) and\n' +
          'Account -> Workers R2 Storage -> Edit (the object puts).\n' +
          "A logged-in wrangler on a workstation uses the person's own rights, so a\n" +
          'run that works by hand proves nothing about this token. See\n' +
          'packages/core/docs/13-backups.md, "What the API token must be allowed to do".\n' +
          `wrangler said:\n${output}`,
      );
    }
    fail(`wrangler ${args.join(' ')} exited ${r.status}\n${output}`);
  }
  return output;
}

function step(name, fn) {
  const t0 = Date.now();
  const value = fn();
  console.log(`[${String(Date.now() - t0).padStart(6)} ms] ${name}`);
  return value;
}

const opts = parseArgs(process.argv.slice(2));
mkdirSync(opts.out, { recursive: true });
const dump = join(opts.out, `${ts}.sql`); // absolute: wrangler resolves relative paths from its own cwd
const shaFile = `${dump.slice(0, -4)}.sha256`;
const bookmarkFile = `${dump.slice(0, -4)}.bookmark`;

step(`export ${opts.database} -> ${dump}`, () => {
  wrangler(['d1', 'export', opts.database, '--remote', '--output', dump]);
});

const sql = step('verify dump', () => {
  if (!existsSync(dump)) fail(`dump is missing: ${dump}`);
  const size = statSync(dump).size;
  if (size < MIN_BYTES) fail(`dump is ${size} bytes, under the ${MIN_BYTES} byte floor`);
  const text = readFileSync(dump, 'utf8');
  const tables = (text.match(/CREATE TABLE/g) ?? []).length;
  if (tables < MIN_TABLES) fail(`dump has ${tables} CREATE TABLE statements, expected at least ${MIN_TABLES}`);
  if (!/INSERT INTO\s+["`]?d1_migrations["`]?/i.test(text)) fail('dump has no INSERT INTO d1_migrations');
  return text;
});

const sha = step('sha256', () => {
  const digest = createHash('sha256').update(readFileSync(dump)).digest('hex');
  writeFileSync(shaFile, `${digest}  ${ts}.sql\n`);
  return digest;
});

const bookmark = step('time travel bookmark', () => {
  const out = wrangler(['d1', 'time-travel', 'info', opts.database]); // database is positional; no --remote
  const m = out.match(/current bookmark is '([0-9a-fA-F-]+)'/);
  if (!m) fail(`no "current bookmark is '<uuid>'" line in time-travel info output:\n${out}`);
  writeFileSync(bookmarkFile, `${m[1]}\n`);
  return m[1];
});

const keys = [];
if (opts.upload) {
  for (const [file, ext] of [
    [dump, 'sql'],
    [shaFile, 'sha256'],
    [bookmarkFile, 'bookmark'],
  ]) {
    const key = `d1/${opts.database}/${ts}.${ext}`;
    step(`upload ${BUCKET}/${key}`, () => {
      wrangler(['r2', 'object', 'put', `${BUCKET}/${key}`, `--file=${file}`, '--remote']);
    });
    keys.push(`${BUCKET}/${key}`);
  }
} else {
  console.log('upload skipped (--no-upload)');
}

console.log('\nbackup complete');
console.log(`  local   : ${dump} (+ .sha256, .bookmark)`);
console.log(`  r2 keys : ${keys.length ? keys.join(', ') : '(none, --no-upload)'}`);
console.log(`  bytes   : ${Buffer.byteLength(sql)}`);
console.log(`  sha256  : ${sha}`);
console.log(`  bookmark: ${bookmark}`);
