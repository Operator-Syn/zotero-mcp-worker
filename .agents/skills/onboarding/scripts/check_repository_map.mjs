#!/usr/bin/env node
/**
 * Read-only checker for this repository's onboarding skill.
 *
 *   node check_repository_map.mjs [--root <repo>]
 *
 * Verifies three things and exits non-zero on any:
 *   1. every repository path indexed in references/repository-map.md exists
 *      and is tracked (paths git ignores are local artefacts and are skipped)
 *   2. every document and source file this project requires an onboarding
 *      reader to be routed to is named in the map and tracked
 *   3. the skill still names the files that own the rules it routes to — the
 *      half a path check cannot see. When a rule moves from one AGENTS.md to
 *      another, every path stays valid and the skill goes quietly wrong.
 *
 * Runs as `bun run check:map`, so it is part of the repository's own gate.
 *
 * Resolution is from this file's own location, so it runs from any working
 * directory. No dependencies, no network, no writes.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// <repo>/.agents/skills/onboarding
const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Coverage rules, derived from this repository's actual layout. A path here
// must be named in the map and tracked, so an untracked file cannot silently
// satisfy the rule.
const REQUIRED = [
  // Governing instructions and overview
  'AGENTS.md',
  'README.md',
  // Declared intent (not status)
  'docs/planning/01-milestones.md',
  // Build and toolchain
  'package.json',
  'bun.lock',
  'tsconfig.base.json',
  'biome.json',
  '.dev.vars.example',
  // MCP app
  'apps/mcp/AGENTS.md',
  'apps/mcp/package.json',
  'apps/mcp/tsconfig.json',
  'apps/mcp/wrangler.jsonc',
  'apps/mcp/vitest.config.ts',
  'apps/mcp/src/index.ts',
  'packages/mcp-core/src/mcp.ts',
  'packages/mcp-core/src/tools.ts',
  'packages/mcp-core/src/zotero.ts',
  'packages/mcp-core/src/shape.ts',
  'packages/mcp-core/src/render.ts',
  'apps/mcp/src/env.d.ts',
  'apps/mcp/src/principal.ts',
  'apps/mcp/src/connect.ts',
  'apps/mcp/src/kofi.ts',
  'apps/mcp/src/account-deletion.ts',
  'apps/mcp/src/email-unsubscribe.ts',
  'apps/mcp/tests/oauth.test.ts',
  'apps/mcp/docs/04-two-credentials.md',
  'apps/mcp/docs/16-kofi.md',
  'apps/mcp/docs/17-email-consent.md',
  'apps/mcp/docs/18-account-deletion.md',
  // The MCP core
  'packages/mcp-core/AGENTS.md',
  'packages/mcp-core/README.md',
  'packages/mcp-core/package.json',
  'packages/mcp-core/tsconfig.json',
  'packages/mcp-core/vitest.config.ts',
  'packages/mcp-core/src/index.ts',
  'packages/mcp-core/src/env.ts',
  'packages/mcp-core/docs/host/01-host-interface.md',
  'packages/mcp-core/docs/tools/01-adding-a-tool.md',
  'packages/mcp-core/tests/boundary.test.ts',
  // Authorization server
  'apps/auth/AGENTS.md',
  'apps/auth/package.json',
  'apps/auth/tsconfig.json',
  'apps/auth/wrangler.jsonc',
  'apps/auth/vitest.config.ts',
  'apps/auth/.dev.vars.example',
  'apps/auth/src/index.ts',
  'apps/auth/src/google.ts',
  'apps/auth/src/state.ts',
  'apps/auth/src/consent.ts',
  'apps/auth/src/base64url.ts',
  'apps/auth/src/env.d.ts',
  'apps/auth/docs/README.md',
  'apps/auth/tests/oauth.test.ts',
  'apps/auth/src/connect.ts',
  'apps/auth/src/session.ts',
  // Shared package
  'packages/core/AGENTS.md',
  'packages/core/package.json',
  'packages/core/tsconfig.json',
  'packages/core/vitest.config.ts',
  'packages/core/src/index.ts',
  'packages/core/src/crypto.ts',
  'packages/core/src/tenants.ts',
  'packages/core/src/accounts.ts',
  'packages/mcp-core/src/reach.ts',
  'packages/core/migrations/0001_tenants.sql',
  'packages/core/migrations/0004_accounts.sql',
  'packages/core/migrations/0005_credential_permissions.sql',
  'packages/core/tests/crypto.test.ts',
  'packages/mcp-core/tests/reach.test.ts',
  'packages/core/tests/tenants.test.ts',
  'packages/core/tests/accounts.test.ts',
  'packages/core/tests/vite-raw.d.ts',
  'packages/core/src/account-deletion.ts',
  'packages/core/src/email-consent.ts',
  'packages/core/migrations/0027_email_consent.sql',
  'packages/core/migrations/0028_account_deletion.sql',
  // Each workspace documents itself; the two with code have docs, the scaffolds
  // say why theirs are empty
  'apps/mcp/docs/01-verify.md',
  'apps/mcp/docs/02-verify-write.md',
  'packages/core/docs/01-schema-and-migrations.md',
  'apps/dashboard/docs/README.md',
  'apps/dashboard/tests/README.md',
  'apps/landing/docs/README.md',
  'apps/landing/tests/README.md',
  // The dashboard
  'apps/dashboard/AGENTS.md',
  'apps/dashboard/package.json',
  'apps/dashboard/tsconfig.json',
  'apps/dashboard/wrangler.jsonc',
  'apps/dashboard/vitest.config.ts',
  'apps/dashboard/src/routes/index.tsx',
  'apps/dashboard/src/components/ConnectPage.tsx',
  'apps/dashboard/src/components/AccountDeletion.tsx',
  'apps/dashboard/src/components/PaymentsPage.tsx',
  'apps/dashboard/src/components/Fallbacks.tsx',
  'apps/dashboard/src/lib/api.ts',
  'apps/dashboard/src/lib/preloadRecovery.ts',
  'packages/core/src/dashboard.ts',
  'packages/core/tests/dashboard.test.ts',
  // Landing
  'apps/landing/AGENTS.md',
  'apps/landing/package.json',
  'apps/landing/tsconfig.json',
  'apps/landing/src/content/legal.ts',
  'apps/landing/src/components/PrivacyPolicy.tsx',
  'apps/landing/src/components/TermsOfService.tsx',
  // Self-hosted server
  'apps/selfhost/AGENTS.md',
  'apps/selfhost/README.md',
  'apps/selfhost/package.json',
  'apps/selfhost/tsconfig.json',
  'apps/selfhost/.env.example',
  'apps/selfhost/src/index.ts',
  'apps/selfhost/src/server.ts',
  'apps/selfhost/src/config.ts',
  'apps/selfhost/src/auth.ts',
  'apps/selfhost/src/guard.ts',
  'apps/selfhost/src/object-store.ts',
  'apps/selfhost/src/sweep.ts',
  'apps/selfhost/src/oauth/authenticator.ts',
  'apps/selfhost/src/oauth/runtime.ts',
  'apps/selfhost/src/oauth/store.ts',
  'apps/selfhost/src/oauth/limits.ts',
  'apps/selfhost/src/oauth/pages.ts',
  'apps/selfhost/src/oauth/google.ts',
  'apps/selfhost/src/oauth/registration.ts',
  'apps/selfhost/src/oauth/maintenance.ts',
  'apps/selfhost/docs/configuration/01-environment.md',
  'apps/selfhost/docs/security/01-request-path.md',
  'apps/selfhost/docs/security/02-oauth.md',
  'apps/selfhost/docs/sign-in/01-connect-claude-and-chatgpt.md',
  'apps/selfhost/docs/storage/01-object-store.md',
  'apps/selfhost/docs/rendering/01-renderer.md',
  'apps/selfhost/tests/boundary.test.ts',
  'apps/selfhost/tests/live/oauth-live.test.ts',
  // Non-bun apps
  'apps/render/AGENTS.md',
  'apps/render/README.md',
  'apps/render/tests/README.md',
  'apps/n8n/AGENTS.md',
  'apps/n8n/compose.yaml',
  'apps/n8n/docs/README.md',
  'apps/n8n/tests/README.md',
  'apps/n8n/scripts/workflows.sh',
  'apps/n8n/workflows/kofi-001-webhook-intake/workflow.json',
  'apps/n8n/workflows/kofi-001-webhook-intake/README.md',
  'apps/n8n/workflows/kofi-010-donation-email/workflow.json',
  // Checks
  'apps/mcp/scripts/verify.mjs',
  'apps/mcp/scripts/verify-write.mjs',
];

function argRoot() {
  const at = process.argv.indexOf('--root');
  if (at !== -1 && process.argv[at + 1]) return resolve(process.argv[at + 1]);
  return resolve(SKILL_DIR, '..', '..', '..');
}

function git(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], { stdio: 'pipe', timeout: 30_000 }).toString();
  } catch {
    return null;
  }
}

const root = argRoot();

if (!existsSync(join(root, 'package.json'))) {
  console.error(`FAIL  no package.json at ${root} — wrong root? pass --root <repo>`);
  process.exit(1);
}
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (pkg.name !== 'zotero-mcp-worker') {
  console.error(`FAIL  ${root} is "${pkg.name}", not zotero-mcp-worker — this skill is repo-specific`);
  process.exit(1);
}

const gitRepo = git(root, ['rev-parse', '--git-dir']) !== null;
const isTracked = (path) => git(root, ['ls-files', '--error-unmatch', path]) !== null;
const isIgnored = (path) => git(root, ['check-ignore', '-q', path]) !== null;

// A token is a repository path only if its first segment is something that
// actually exists at the top of this checkout. That keeps `/health`,
// `@cloudflare/vitest-plugin` and `SELF.fetch` out of the path set.
const TOP = new Set(readdirSync(root));

function toPath(token) {
  if (token.includes('<') || token.includes('>')) return null; // placeholder
  if (token.includes(' ')) return null;
  if (token.startsWith('/')) return null; // URL path or route
  if (/^[a-z]+:\/\//i.test(token)) return null; // URL
  const bare = token.replace(/:\d+(-\d+)?$/, '').replace(/^\.\//, '');
  if (!bare) return null;
  const first = bare.split('/')[0];
  if (!TOP.has(first)) return null;
  return bare;
}

const mapPath = join(SKILL_DIR, 'references', 'repository-map.md');
if (!existsSync(mapPath)) {
  console.error(`FAIL  missing ${mapPath}`);
  process.exit(1);
}
const mapText = readFileSync(mapPath, 'utf8');

const indexed = new Set();
for (const match of mapText.matchAll(/`([^`\n]+)`/g)) {
  const path = toPath(match[1].trim());
  if (path) indexed.add(path);
}

const problems = [];

for (const path of [...indexed].sort()) {
  if (gitRepo && isIgnored(path)) continue; // private or generated: not part of the contract
  const abs = join(root, path);
  if (!existsSync(abs)) {
    problems.push(`indexed path does not exist: ${path}`);
    continue;
  }
  if (statSync(abs).isDirectory()) continue;
  if (gitRepo && !isTracked(path)) problems.push(`indexed path is not tracked by git: ${path}`);
}

for (const required of REQUIRED) {
  if (!mapText.includes(required)) {
    problems.push(`required document or source not indexed in the map: ${required}`);
    continue;
  }
  if (!existsSync(join(root, required))) {
    problems.push(`required path missing from the checkout: ${required}`);
    continue;
  }
  if (gitRepo && !isTracked(required)) problems.push(`required path exists but is untracked: ${required}`);
}

const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
for (const needle of ['Scope check', 'references/repository-map.md', 'docs/planning']) {
  if (!skill.includes(needle)) problems.push(`SKILL.md no longer covers: ${needle}`);
}

// Every playbook must be reachable, and every relative link in the skill's own
// markdown must resolve. A playbook nothing links to is dead weight an author
// forgot to route; a link to a file that is not there sends an agent nowhere.
const refDir = join(SKILL_DIR, 'references');
const playbooks = existsSync(refDir)
  ? readdirSync(refDir)
      .filter((name) => name.endsWith('.md'))
      .sort()
  : [];

for (const name of playbooks) {
  const rel = `references/${name}`;
  const linked =
    skill.includes(rel) ||
    playbooks.some((other) => other !== name && readFileSync(join(refDir, other), 'utf8').includes(rel));
  if (!linked) problems.push(`playbook is linked from nowhere: ${rel}`);
}

const mdFiles = [
  join(SKILL_DIR, 'SKILL.md'),
  join(refDir, 'repository-map.md'),
  ...playbooks.map((name) => join(refDir, name)),
];
for (const file of mdFiles) {
  if (!existsSync(file)) continue;
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const target = match[1];
    if (/^[a-z]+:/i.test(target) || target.startsWith('#') || target.startsWith('/')) continue;
    if (!existsSync(resolve(dirname(file), target.split('#')[0]))) {
      problems.push(`relative link points at nothing: ${target} in ${basename(file)}`);
    }
  }
}

// A workspace that has its own test or typecheck script must be in the root
// gate. `bun run check` is the only command anyone runs before reporting work
// done, so a workspace missing from the chain is a suite that never runs — the
// failure looks like "all green" while a whole workspace is untested.
for (const pattern of pkg.workspaces ?? []) {
  const parent = join(root, pattern.replace(/\/?\*$/, ''));
  if (!existsSync(parent)) continue;
  for (const entry of readdirSync(parent).sort()) {
    const manifest = join(parent, entry, 'package.json');
    if (!existsSync(manifest)) continue;
    const ws = `${pattern.replace(/\/?\*$/, '')}/${entry}`.replace(/\/+/g, '/');
    const wsPkg = JSON.parse(readFileSync(manifest, 'utf8'));
    const wsScripts = wsPkg.scripts ?? {};
    for (const task of ['typecheck', 'test']) {
      if (!wsScripts[task]) continue;
      if (!(pkg.scripts?.[task] ?? '').includes(`--cwd ${ws}`)) {
        problems.push(
          `workspace ${ws} has a \`${task}\` script the root \`${task}\` never runs — add \`bun run --cwd ${ws} ${task}\` to it, or the suite is dead weight`,
        );
      }
    }
  }
}

// Ownership needles. These are the claims that go wrong silently: the rule
// moved to another file, every path in the map still resolves, and the skill
// keeps telling an agent to look where the rule used to live. Each entry is
// [file relative to the skill, text it must still name, why it matters].
const OWNERSHIP = [
  ['SKILL.md', 'apps/mcp/AGENTS.md', "the Worker's invariants live in the app's AGENTS.md"],
  ['SKILL.md', 'apps/auth/AGENTS.md', "the authorization server's credential split and sign-in rules live there"],
  ['SKILL.md', 'packages/core/AGENTS.md', "the schema and AAD rules live in core's AGENTS.md"],
  ['SKILL.md', 'packages/core/vitest.config.ts', 'core pins its own test runtime and D1 binding'],
  [
    'SKILL.md',
    'packages/mcp-core/AGENTS.md',
    "the protocol, tool and Zotero-client invariants live in the MCP core's AGENTS.md",
  ],
  [
    'SKILL.md',
    'apps/selfhost/AGENTS.md',
    "the self-hosted server's token, Origin and object-store invariants live in its own AGENTS.md",
  ],
  ['SKILL.md', 'docs/planning', 'planning stays declared intent, not status'],
  ['SKILL.md', 'apps/dashboard/AGENTS.md', 'the dashboard workspace owns its UI and no-storage rules'],
  ['SKILL.md', 'apps/landing/AGENTS.md', 'the landing workspace owns CSP, legal copy and deploy-time checks'],
  ['SKILL.md', 'apps/render/AGENTS.md', 'the renderer workspace owns its container and token contract'],
  ['SKILL.md', 'apps/n8n/AGENTS.md', 'the n8n workspace owns regular mode and the Ko-fi claim-email runner'],
  ['references/repository-map.md', 'packages/core/vitest.config.ts', "a test author is routed to core's own runner"],
  ['references/repository-map.md', 'packages/core/tests/', 'a shared-module test belongs beside the module'],
  [
    'references/repository-map.md',
    'packages/mcp-core/tests/',
    'a test of a tool or the Zotero client belongs in the MCP core',
  ],
  [
    'references/repository-map.md',
    'packages/core/src/account-deletion.ts',
    'account deletion routes to the shared schema/purge owner',
  ],
  [
    'references/repository-map.md',
    'apps/dashboard/src/lib/preloadRecovery.ts',
    'stale-chunk recovery is routed to its real implementation',
  ],
  [
    'references/cross-workspace-flows.md',
    'apps/mcp/src/principal.ts',
    'the OAuth tenant gate trace names the current gate',
  ],
  [
    'references/cross-workspace-flows.md',
    'apps/auth/src/session.ts',
    'the auth/session trace names the revocation owner',
  ],
  [
    'references/cross-workspace-flows.md',
    'packages/core/src/account-deletion.ts',
    'the purge trace names the shared owner',
  ],
  ['references/cross-workspace-flows.md', 'apps/n8n/AGENTS.md', 'the Ko-fi trace names the n8n boundary'],
  ['references/recovering-interrupted-work.md', 'STATE.md', 'recovery reads the current claim file, not slice files'],
  [
    'references/recovering-interrupted-work.md',
    'git worktree list',
    'recovery checks linked worktrees before touching the primary',
  ],
];
for (const [file, needle, why] of OWNERSHIP) {
  const abs = join(SKILL_DIR, file);
  if (!existsSync(abs)) {
    problems.push(`ownership check has no file to read: ${file}`);
    continue;
  }
  if (!readFileSync(abs, 'utf8').includes(needle)) {
    problems.push(`${file} no longer names \`${needle}\` — ${why}`);
  }
}

// Workspace instructions must point at the root's shared rules. A workspace
// AGENTS.md is what an agent opens when it is routed "the app owns the Worker
// contract", so a file that never names the root leaves that agent with the
// app's rules and none of the repository's: no worktree, no claim, no secrets
// rule. Silence reads as "nothing else applies", which is the failure.
for (const dir of ['apps', 'packages']) {
  let entries = [];
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    continue;
  }
  for (const entry of entries) {
    const rel = `${dir}/${entry.name}/AGENTS.md`;
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, 'utf8');
    if (!text.includes('root `AGENTS.md`')) {
      problems.push(
        `${rel} never names the root \`AGENTS.md\`, so the shared rules (worktree, claims, secrets) do not reach an agent that reads only this workspace`,
      );
    }
  }
}

if (problems.length) {
  for (const problem of problems) console.error(`FAIL  ${problem}`);
  console.error(`\n${problems.length} problem(s): the onboarding map does not match the checkout`);
  process.exit(1);
}

console.log(`ok: ${indexed.size} indexed paths exist${gitRepo ? ' and are tracked' : ''}`);
console.log(`ok: ${REQUIRED.length} required documents and sources are indexed`);
console.log(`root: ${root}`);
