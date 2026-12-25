// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the assertions read literal compose, env and workflow text that contains ${...} placeholders
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import rootManifest from '../../../package.json';
import manifest from '../package.json';
import { ConfigError, DEFAULT_PORT, loadConfig } from '../src/config';

/**
 * The published image is a distribution surface, not a build artefact for one machine: it must carry the self-hosted
 * server and the MCP core and nothing of the hosted service, and its compose file, env template and workflow must keep
 * the owner's tag-only publishing rule. Docker is not available inside this test, so the Dockerfile is read as text
 * and the images workflow greps the built image in CI.
 */

const read = (relative: string): string => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

const DOCKERFILE = read('../Dockerfile');
const DOCKERIGNORE = read('../../../.dockerignore');
const COMPOSE = read('../../../compose.yaml');
const ENV_EXAMPLE = read('../../../.env.example');
const WORKFLOW = read('../../../.github/workflows/images.yml');

/** Comments dropped, blank lines dropped, backslash continuations joined into one instruction. */
function instructions(text: string): string[] {
  const result: string[] = [];
  let pending = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.endsWith('\\')) {
      pending += `${line.slice(0, -1).trimEnd()} `;
      continue;
    }
    result.push(`${pending}${line}`.trim());
    pending = '';
  }
  if (pending !== '') result.push(pending.trim());
  return result;
}

interface Stage {
  readonly name: string;
  readonly base: string;
  readonly body: string[];
}

function parseStages(text: string): Stage[] {
  const stages: Stage[] = [];
  for (const line of instructions(text)) {
    const from = /^FROM\s+(\S+)\s+AS\s+([\w-]+)$/i.exec(line);
    if (from !== null) {
      stages.push({ name: from[2] ?? '', base: from[1] ?? '', body: [] });
      continue;
    }
    const current = stages.at(-1);
    if (current === undefined) throw new Error(`the Dockerfile starts with "${line}" instead of FROM`);
    current.body.push(line);
  }
  return stages;
}

const STAGES = parseStages(DOCKERFILE);

function stage(name: string): Stage {
  const found = STAGES.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`the Dockerfile has no stage named ${name}`);
  return found;
}

interface CopyInstruction {
  readonly from: string | null;
  readonly sources: readonly string[];
  readonly destination: string;
}

function copiesIn(body: readonly string[]): CopyInstruction[] {
  const copies: CopyInstruction[] = [];
  for (const line of body) {
    if (!/^COPY\s/i.test(line)) continue;
    let from: string | null = null;
    const paths: string[] = [];
    for (const arg of line.split(/\s+/).slice(1)) {
      if (arg.startsWith('--from=')) from = arg.slice('--from='.length);
      else if (!arg.startsWith('--')) paths.push(arg);
    }
    copies.push({ from, sources: paths.slice(0, -1), destination: paths.at(-1) ?? '' });
  }
  return copies;
}

describe('the self-host server image', () => {
  const install = stage('install');
  const runtime = stage('runtime');
  const runtimeText = runtime.body.join('\n');

  it('pins both stages to the Bun version the root manifest pins and never uses latest', () => {
    const version = (rootManifest.packageManager ?? '').replace(/^bun@/, '');
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(STAGES.map((candidate) => candidate.base)).toEqual([`oven/bun:${version}-slim`, `oven/bun:${version}-slim`]);
    expect(DOCKERFILE).not.toMatch(/oven\/bun:latest/);
  });

  it('builds from the monorepo root and installs only the production workspace links from the lockfile', () => {
    expect(STAGES.at(-1)?.name).toBe('runtime');
    const copies = copiesIn(install.body);
    expect(copies.every((copy) => copy.from === null)).toBe(true);
    expect(copies.flatMap((copy) => copy.sources).sort()).toEqual([
      'apps/selfhost/package.json',
      'bun.lock',
      'package.json',
      'packages/mcp-core/package.json',
      'patches',
    ]);
    expect(install.body).toContain('RUN bun install --frozen-lockfile --production');
    expect(DOCKERFILE).not.toMatch(/^COPY\s+\.\s+/m);
  });

  it('copies the bun patches the root manifest declares, so the install applies them', () => {
    const declared = Object.values(rootManifest.patchedDependencies ?? {});
    expect(declared.length).toBeGreaterThan(0);
    // The patch file name carries a literal %2F (bun encodes the scope slash), so join paths instead of new URL().
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    for (const file of declared) expect(readFileSync(`${root}${file}`, 'utf8').length).toBeGreaterThan(0);
  });

  it('copies only the selfhost app, the MCP core workspace files and the license into the runtime stage', () => {
    const copies = copiesIn(runtime.body);
    const local = copies.filter((copy) => copy.from === null);
    expect(local.map((copy) => `${copy.sources.join(' ')} -> ${copy.destination}`).sort()).toEqual([
      'LICENSE -> /app/LICENSE',
      'apps/selfhost/package.json -> /app/apps/selfhost/package.json',
      'apps/selfhost/src -> /app/apps/selfhost/src',
      'packages/mcp-core/package.json -> /app/packages/mcp-core/package.json',
      'packages/mcp-core/src -> /app/packages/mcp-core/src',
    ]);
    for (const copy of local) {
      expect(copy.sources.join(' ')).toMatch(/^(LICENSE|(apps\/selfhost|packages\/mcp-core)\/(src|package\.json))$/);
    }
    const linked = copies.filter((copy) => copy.from !== null);
    expect(linked.map((copy) => `${copy.from}:${copy.sources.join(' ')} -> ${copy.destination}`)).toEqual([
      'install:/repo/node_modules -> /app/node_modules',
    ]);
  });

  it('ships the AGPL license text in the runtime stage', () => {
    expect(runtime.body).toContain('COPY --chown=bun:bun LICENSE /app/LICENSE');
  });

  it('names no hosted app, package or MCP core package in the runtime stage', () => {
    expect(runtimeText).not.toMatch(/(^|[^\w-])(apps\/(mcp|auth|dashboard|landing)|packages\/core)(\b|\/)/);
    expect(runtimeText).not.toContain('@zmcp/core');
    expect(runtimeText).not.toMatch(/^COPY\s+\.\s+/m);
  });

  it('runs unprivileged, from the selfhost package, with the container defaults and the store volume', () => {
    expect(runtime.body.filter((line) => /^USER\s/i.test(line))).toEqual(['USER bun']);
    expect(runtimeText).not.toMatch(/^USER\s+(root|0)$/m);
    expect(runtimeText).toContain('WORKDIR /app/apps/selfhost');
    expect(runtimeText).toContain('BIND_ADDRESS=0.0.0.0');
    expect(runtimeText).toContain(`PORT=${DEFAULT_PORT}`);
    expect(runtimeText).toContain('ZOTERO_WRITE_ENABLED=false');
    expect(runtimeText).toMatch(new RegExp(`^EXPOSE ${DEFAULT_PORT}$`, 'm'));

    const storeDir = /STORE_DIR=(\S+)/.exec(runtimeText)?.[1];
    const volume = /VOLUME \["([^"]+)"\]/.exec(runtimeText)?.[1];
    expect(storeDir).toBe('/data');
    expect(volume).toBe(storeDir);
    expect(runtimeText).toContain('mkdir -p /data && chown bun:bun /data');

    const cmd = runtime.body.at(-1);
    expect(cmd).toBe('CMD ["bun", "run", "start"]');
    expect(manifest.scripts.start).toBe('bun src/index.ts');
  });

  it('probes /health without curl or wget and follows the configured port', () => {
    const healthcheck = runtime.body.find((line) => line.startsWith('HEALTHCHECK '));
    expect(healthcheck).toBeDefined();
    expect(healthcheck).toContain('/health');
    expect(healthcheck).toContain('process.env.PORT');
    expect(healthcheck).toContain('"bun"');
  });
});

describe('the image build context', () => {
  const patterns = DOCKERIGNORE.split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

  it('keeps every hosted app and the shared core out of the root build context', () => {
    for (const path of ['apps/mcp', 'apps/auth', 'apps/dashboard', 'apps/landing', 'packages/core']) {
      expect(patterns).toContain(path);
    }
    expect(patterns.filter((line) => line.startsWith('!'))).toEqual([]);
  });

  it('keeps local state, dependencies and secrets out of the image', () => {
    for (const path of ['.git', 'node_modules', '.env', '.dev.vars*']) expect(patterns).toContain(path);
  });
});

describe('the distribution compose file and its env template', () => {
  const compose = COMPOSE.split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  function envAssignments(text: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const line of text.split('\n')) {
      const match = /^([A-Z_]+)=(.*)$/.exec(line);
      if (match?.[1] !== undefined) env[match[1]] = match[2] ?? '';
    }
    return env;
  }

  it('pins both images to GHCR names under one IMAGE_TAG default, never latest', () => {
    const images = [...compose.matchAll(/^\s+image:\s+(\S+)$/gm)].map((match) => match[1] ?? '');
    expect(images).toHaveLength(2);
    for (const image of images) {
      expect(image).toMatch(/^ghcr\.io\/operator-syn\/eisora-(mcp|renderer):\$\{IMAGE_TAG:-v\d+\.\d+\.\d+\}$/);
    }
    expect(images.join('\n')).toContain('ghcr.io/operator-syn/eisora-mcp:');
    expect(images.join('\n')).toContain('ghcr.io/operator-syn/eisora-renderer:');
    const defaults = images.map((image) => /\$\{IMAGE_TAG:-(v\d+\.\d+\.\d+)\}/.exec(image)?.[1]);
    expect(new Set(defaults).size).toBe(1);
    expect(compose).not.toContain(':latest');
  });

  it('makes the renderer an optional profile wired from RENDER_TOKEN, with no published port', () => {
    expect(compose).toContain('profiles:\n      - renderer');
    expect((compose.match(/^\s+profiles:/gm) ?? []).length).toBe(1);
    expect(compose).toContain('RENDER_URL: ${RENDER_TOKEN:+http://renderer:8000}');
    expect(compose).toContain('RENDER_TOKEN: ${RENDER_TOKEN:-}');
    expect((compose.match(/^\s+ports:/gm) ?? []).length).toBe(1);
    expect(compose).toContain('read_only: true');
    expect(compose).toContain('mem_limit: 512m');
    expect(compose).toContain('pids_limit: 256');
    expect(compose).toContain('cap_drop:');
  });

  it('publishes the server on loopback, binds all interfaces in the container and mounts the store volume', () => {
    expect(compose).toContain('BIND_ADDRESS: 0.0.0.0');
    expect(compose).toContain('"127.0.0.1:${PORT:-8765}:${PORT:-8765}"');
    expect(compose).toMatch(/^\s+volumes:\n\s+- eisora-store:\$\{STORE_DIR:-[^}]+\}$/m);
    expect(compose).toContain('security_opt:\n      - no-new-privileges:true');
    for (const key of [
      'MCP_AUTH_TOKEN',
      'ZOTERO_API_KEY',
      'ZOTERO_WRITE_ENABLED',
      'PORT',
      'ALLOWED_HOSTS',
      'STORE_DIR',
      'RENDER_TOKEN',
    ]) {
      expect(compose).toMatch(new RegExp(`^\\s+${key}:`, 'm'));
    }
    expect(compose).toContain('${IMAGE_TAG:-');
  });

  it('forwards the documented optional server variables as empty passthroughs and keeps BIND_ADDRESS fixed', () => {
    for (const key of [
      'MAX_BODY_BYTES',
      'DEFAULT_STYLE',
      'ZOTERO_LIBRARY_TYPE',
      'ZOTERO_LIBRARY_ID',
      'ZOTERO_USER_ID',
      'ZOTERO_MAX_CONCURRENCY',
    ]) {
      expect(compose).toMatch(new RegExp(`^\\s+${key}: \\$\\{${key}:-\\}$`, 'm'));
    }
    expect(compose).toContain('BIND_ADDRESS: 0.0.0.0');
    expect(compose).not.toMatch(/BIND_ADDRESS:\s*\$\{/);
  });

  it('ships the env template with exactly the documented variables, one comment line each', () => {
    const env = envAssignments(ENV_EXAMPLE);
    expect(Object.keys(env).sort()).toEqual([
      'ALLOWED_HOSTS',
      'IMAGE_TAG',
      'MCP_AUTH_TOKEN',
      'PORT',
      'RENDER_TOKEN',
      'STORE_DIR',
      'ZOTERO_API_KEY',
      'ZOTERO_WRITE_ENABLED',
    ]);
    const lines = ENV_EXAMPLE.split('\n');
    for (const key of Object.keys(env)) {
      const at = lines.findIndex((line) => line.startsWith(`${key}=`));
      expect(at).toBeGreaterThan(0);
      expect((lines[at - 1] ?? '').startsWith(`# ${key} `)).toBe(true);
    }
    expect(env.ZOTERO_WRITE_ENABLED).toBe('false');
    expect(env.PORT).toBe(String(DEFAULT_PORT));
    expect(env.STORE_DIR).toBe('/data');
    expect(env.RENDER_TOKEN).toBe('');
    expect(env.IMAGE_TAG).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(compose).toContain(`IMAGE_TAG:-${env.IMAGE_TAG}`);
  });

  it('refuses to start from the template until the token is replaced, through the server config', () => {
    const env = envAssignments(ENV_EXAMPLE);
    env.ZOTERO_API_KEY = 'dummy_key_for_the_image_test';
    let message = '';
    try {
      loadConfig(env);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      message = error.message;
    }
    expect(message).toContain('MCP_AUTH_TOKEN looks like a placeholder');
  });
});

describe('the images workflow', () => {
  const workflow = WORKFLOW.split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  function job(name: string): string {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    if (start === -1) throw new Error(`the workflow has no job named ${name}`);
    const body = workflow.slice(start + 1);
    const next = body.slice(1).search(/\n {2}[\w-]+:\n/);
    return next === -1 ? body : body.slice(0, next + 1);
  }

  it('publishes only on a semantic-version tag or a dispatch, never on a branch push or a pull request', () => {
    expect(workflow).toMatch(/^ {2}push:\n {4}tags:\n {6}- "v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+"$/m);
    expect(workflow).not.toContain('- "v*"');
    expect(workflow).not.toMatch(/^ {4}branches:/m);
    expect(workflow).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(workflow).toMatch(/^ {2}pull_request:\n {4}paths:/m);
    expect(job('verify')).toMatch(/^ {4}if: github\.event_name == 'pull_request'$/m);
    expect(job('publish')).toMatch(/^ {4}if: github\.event_name != 'pull_request'$/m);
    const release = job('release');
    expect(release).toMatch(/^ {4}needs: publish$/m);
    expect(release).toMatch(/^ {4}if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)$/m);
    expect(workflow).not.toContain('pull_request_target');
  });

  it('guards both publishing jobs at runtime so a non-version tag cannot publish or release', () => {
    const guard = "grep -Eq '^v[0-9]+\\.[0-9]+\\.[0-9]+$'";
    const semverTag = /^v[0-9]+\.[0-9]+\.[0-9]+$/;
    for (const tag of ['v0.1.0', 'v12.34.56']) expect(semverTag.test(tag)).toBe(true);
    for (const tag of ['vtest', 'v1', 'v0.1', 'v1.2.3-rc1', 'v1.2.3.4', '1.2.3']) {
      expect(semverTag.test(tag)).toBe(false);
    }

    const publish = job('publish');
    expect(publish).toContain(guard);
    expect(publish).toMatch(/^ {8}if: github\.event_name == 'push'$/m);
    expect(publish).toContain('exit 1');

    const release = job('release');
    expect(release).toContain(guard);
    expect(release).toContain('exit 1');
  });

  it('greps the image source for every import form of the hosted core', () => {
    const verify = job('verify');
    const pattern = /! grep -RE "([^"]+)" \/app\/apps\/selfhost\/src/.exec(verify)?.[1];
    expect(pattern).toBeDefined();
    const hostedCore = new RegExp(pattern ?? '');
    for (const line of [
      "import { x } from '@zmcp/core';",
      'import { x } from "@zmcp/core";',
      "import '@zmcp/core';",
      'import "@zmcp/core";',
      "const m = await import('@zmcp/core');",
      'const c = require("@zmcp/core");',
    ]) {
      expect(hostedCore.test(line)).toBe(true);
    }
    for (const line of ["import { x } from '@zmcp/mcp-core';", "import { x } from '../config';"]) {
      expect(hostedCore.test(line)).toBe(false);
    }
  });

  it('watches every path that feeds the images on a pull request', () => {
    for (const path of [
      'apps/selfhost/**',
      'packages/mcp-core/**',
      'apps/render/**',
      'compose.yaml',
      '.env.example',
      '.dockerignore',
      'package.json',
      'bun.lock',
      'patches/**',
      '.github/workflows/images.yml',
    ]) {
      expect(workflow).toContain(`      - ${path}`);
    }
  });

  it('pins every action to a full commit SHA and leaves no checkout token behind', () => {
    const uses = workflow.match(/^\s*(?:-\s+)?uses:\s*\S+/gm) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/uses:\s*[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    const checkouts = (workflow.match(/uses:\s*actions\/checkout@/g) ?? []).length;
    expect(checkouts).toBeGreaterThan(0);
    expect((workflow.match(/persist-credentials:\s*false/g) ?? []).length).toBe(checkouts);
  });

  it('uses the job token and no other secret, with the least permission for each job', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(workflow.match(/secrets\.[A-Z_]+/g) ?? []).toEqual(['secrets.GITHUB_TOKEN']);
    expect(job('publish')).toMatch(/^ {4}permissions:\n {6}contents: read\n {6}packages: write$/m);
    expect(job('release')).toMatch(/^ {4}permissions:\n {6}contents: write$/m);
    expect(workflow).not.toContain(':latest');
  });

  it('builds both images for amd64 and arm64 and pushes them tagged with IMAGE_TAG', () => {
    const publish = job('publish');
    expect((publish.match(/platforms: linux\/amd64,linux\/arm64/g) ?? []).length).toBe(2);
    expect(publish).toContain('registry: ghcr.io');
    expect(publish).toContain('username: ${{ github.actor }}');
    expect(publish).toContain('password: ${{ secrets.GITHUB_TOKEN }}');
    expect(publish).toContain('tags: ghcr.io/operator-syn/eisora-mcp:${{ env.IMAGE_TAG }}');
    expect(publish).toContain('tags: ghcr.io/operator-syn/eisora-renderer:${{ env.IMAGE_TAG }}');
    expect(workflow).toContain("github.event_name == 'workflow_dispatch' && 'test' || github.ref_name");
  });

  it('labels both published images with the AGPL license', () => {
    const publish = job('publish');
    expect((publish.match(/org\.opencontainers\.image\.licenses=AGPL-3\.0-only/g) ?? []).length).toBe(2);
  });

  it('proves on a pull request that the built server image carries no hosted business code', () => {
    const verify = job('verify');
    expect(verify).toContain('file: apps/selfhost/Dockerfile');
    expect(verify).toContain('file: apps/render/Dockerfile');
    expect((verify.match(/platforms: linux\/amd64$/gm) ?? []).length).toBe(2);
    expect((verify.match(/push: false/g) ?? []).length).toBe(2);
    expect(verify).toContain(
      'for path in apps/mcp apps/auth apps/dashboard apps/landing packages/core node_modules/@zmcp/core',
    );
    expect(verify).toContain('! grep -RE');
    expect(verify).toContain('http://127.0.0.1:18765/health');
  });

  it('releases the compose file and env template pinned to the tag', () => {
    const release = job('release');
    expect(release).toContain('softprops/action-gh-release@');
    expect(release).toContain('tag_name: ${{ github.ref_name }}');
    expect(release).toContain('generate_release_notes: true');
    expect(release).toContain('release/compose.yaml');
    expect(release).toContain('release/.env.example');
    expect(release).toContain('IMAGE_TAG=${TAG}');
    expect(release).toContain('IMAGE_TAG:-');
  });
});
