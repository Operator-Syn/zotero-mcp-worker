#!/usr/bin/env node
/**
 * Read-only checker for `packages/core/migrations`.
 *
 *   node check_migrations.mjs [--root <repo>]
 *
 * D1 replays a migration by *name*, in the order this directory gives it, so
 * the prefix is the applied order and a repeated prefix is an order nothing
 * decides. Two files already share `0011` and both are applied to production
 * (issue #97), which is why this exists. It verifies three things and exits
 * non-zero on any:
 *
 *   1. every file is named `NNNN_name.sql`
 *   2. no two files share a prefix, except the group in ACCEPTED below, which
 *      is already applied and cannot be renumbered without a production write
 *      to `d1_migrations`
 *   3. every migration is imported by at least one suite's schema builder, and
 *      every such import names a file that exists
 *
 * Rule 3 is the one that pays for itself. A migration no suite builds is a
 * schema nobody tests (0009 is built by `apps/auth`; the MCP helper does not
 * carry it), and a rename that outruns its import leaves a test file pointing
 * at a file that is not there — both read later as a failing test in an
 * unrelated slice.
 *
 * What this deliberately does **not** check is the order a builder applies
 * them in. `apps/mcp/tests/helpers/isolation.ts` runs `0001, 0004, 0002,
 * 0010, 0003, …` on purpose: `accounts` has to exist before anything that
 * references it, and a table rebuild must follow the audit table it rebuilds.
 * That order is the builder's business, and a checker that dictated filename
 * order would fail a correct tree — which is worse than the gap it closes.
 *
 * Gaps are legal: a number is spent, not borrowed. Renaming an applied
 * migration is not: wrangler treats it as pending and replays it against
 * tables that already exist. ACCEPTED is the one door through rule 2, and it
 * is meant to close when the operator renumbers the pair.
 *
 * Runs as `bun run check:migrations`, so it is part of the repository's gate.
 * Resolution is from this file's own location, so it runs from any working
 * directory. No dependencies, no network, no writes.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// <repo>/.agents/skills/onboarding
const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(SKILL_DIR, '..', '..', '..');

const MIGRATIONS_DIR = 'packages/core/migrations';

/** Where a schema builder may live: every workspace's own tests/ directory. */
const TEST_ROOTS = ['apps', 'packages'];

/**
 * The prefixes more than one live file shares, on purpose, because every member
 * is already applied to production. A third file under the same prefix is a
 * failure, not an exception. Delete an entry in the same change that renumbers
 * its files — and do that only with the operator's approval, because it edits
 * `d1_migrations`.
 */
const ACCEPTED = [['0011_donation_invoices.sql', '0011_file_links.sql']];

const NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const REFERENCE = /\/migrations\/([\w.]+\.sql)\?raw/g;

function fail(lines) {
  for (const line of lines) console.error(`✘ ${line}`);
  process.exitCode = 1;
}

/** Every .ts/.tsx file under `<workspace>/tests/`, for either workspace set. */
function suiteFiles(root) {
  const found = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory);
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry)) found.push(path);
    }
  };
  for (const workspace of TEST_ROOTS) {
    const workspacePath = join(root, workspace);
    let packages;
    try {
      packages = readdirSync(workspacePath);
    } catch {
      continue;
    }
    for (const name of packages) {
      const tests = join(workspacePath, name, 'tests');
      if (existsSync(tests)) walk(tests);
    }
  }
  return found;
}

function main() {
  const root = REPO_ROOT;
  const dir = join(root, MIGRATIONS_DIR);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  if (files.length === 0) {
    fail([`${MIGRATIONS_DIR} holds no .sql files; this checker is looking in the wrong place`]);
    return;
  }

  // 1. names
  const malformed = files.filter((name) => !NAME.test(name));
  if (malformed.length > 0) {
    fail(malformed.map((name) => `${MIGRATIONS_DIR}/${name} is not named NNNN_name.sql`));
  }

  // 2. duplicate prefixes, with the accepted groups subtracted
  const byPrefix = new Map();
  for (const name of files) {
    const match = NAME.exec(name);
    if (match === null) continue;
    byPrefix.set(match[1], [...(byPrefix.get(match[1]) ?? []), name]);
  }
  const acceptedGroups = ACCEPTED.map((group) => [...group].sort().join(','));
  const duplicated = [];
  for (const [prefix, group] of byPrefix) {
    if (group.length < 2) continue;
    duplicated.push(...group);
    if (acceptedGroups.includes([...group].sort().join(','))) continue;
    fail([
      `${MIGRATIONS_DIR}: ${group.join(' and ')} share the prefix ${prefix}, so the applied order is decided by filename, not by the number.`,
      '  Give the newer file a fresh prefix. Never rename a migration that is already applied — see 01-schema-and-migrations.md.',
    ]);
  }

  // 3. every migration built by some suite, and every reference resolvable
  const referencedBy = new Map();
  const dangling = [];
  for (const path of suiteFiles(root)) {
    const source = readFileSync(path, 'utf8');
    for (const match of source.matchAll(REFERENCE)) {
      const name = match[1];
      if (!files.includes(name)) {
        dangling.push(`${relative(root, path)} imports ${MIGRATIONS_DIR}/${name}, which does not exist`);
        continue;
      }
      referencedBy.set(name, [...(referencedBy.get(name) ?? []), relative(root, path)]);
    }
  }
  const unbuilt = files.filter((name) => !referencedBy.has(name));
  if (dangling.length > 0) fail(dangling);
  if (unbuilt.length > 0) {
    fail(
      unbuilt.map(
        (name) => `no suite builds ${MIGRATIONS_DIR}/${name}: a migration nothing applies is a table nothing tests`,
      ),
    );
  }

  if (process.exitCode === undefined) {
    const acceptedNote =
      duplicated.length > 0 ? ` (with the applied duplicate: ${[...new Set(duplicated)].sort().join(', ')})` : '';
    console.log(`ok: ${files.length} migrations named and unique in prefix${acceptedNote}, all built by a suite`);
  }
}

main();
