import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import manifest from '../package.json';
import {
  directToolRuns,
  forbidden,
  nonLiteralLoads,
  OAUTH_PROVIDER_FILE,
  OAUTH_PROVIDER_PACKAGE,
  scanTree,
  sourceFiles,
  specifiersOf,
  WORKERS_RUNTIME_MODULE,
} from './helpers/scan';

/**
 * A single-user server has no accounts, no D1, no donations, no mail and no quotas, and it must start on a machine that
 * has none of them. This file is the proof that it stays that way: a new hosted dependency, a computed import that
 * hides one, or a tool run that bypasses the core fails here, in the pull request that adds it, rather than in an
 * image that cannot start.
 */

const SRC = join(import.meta.dir, '..', 'src');
const sources = sourceFiles(SRC).map((file) => ({
  name: file.slice(SRC.length + 1),
  text: readFileSync(file, 'utf8'),
}));

/** A throwaway source tree, written file by file, for aiming the scanner at what it must catch. */
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'eisora-scan-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

describe('the self-hosted server imports no business code', () => {
  it('sees the source it is meant to police', () => {
    expect(sources.map((s) => s.name)).toContain('server.ts');
    expect(sources.length).toBeGreaterThanOrEqual(6);
  });

  it('imports only the MCP core, Node and Bun built-ins and its own files', () => {
    const offences = sources.flatMap(({ name, text }) =>
      specifiersOf(text).flatMap((specifier) => {
        const why = forbidden(specifier, name);
        return why === null ? [] : [`${name} imports "${specifier}": ${why}`];
      }),
    );
    expect(offences).toEqual([]);
  });

  it('loads nothing by a computed specifier', () => {
    const offences = sources.flatMap(({ name, text }) => nonLiteralLoads(text).map((call) => `${name}: ${call}`));
    expect(offences).toEqual([]);
  });

  it('runs no tool directly: the only route to the tools is handleMcpPost', () => {
    const offences = sources.flatMap(({ name, text }) => directToolRuns(text).map((call) => `${name}: ${call}`));
    expect(offences).toEqual([]);
    for (const { name, text } of sources) expect(`${name}:${/zotero_[a-z_]+/.test(text)}`).toBe(`${name}:false`);
  });

  it('declares the MCP core as its only workspace dependency, and no Cloudflare package but the OAuth provider', () => {
    const declared = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(declared.filter((name) => name.startsWith('@zmcp/'))).toEqual(['@zmcp/mcp-core']);
    // One named exception (docs/security/02-oauth.md): the library apps/auth runs, which needs no Cloudflare account.
    expect(declared.filter((name) => name.includes('cloudflare') || name === 'wrangler')).toEqual([
      OAUTH_PROVIDER_PACKAGE,
    ]);
  });

  it('lets one file, and only that file, import the OAuth provider library', () => {
    const importers = sources
      .filter(({ text }) => specifiersOf(text).includes(OAUTH_PROVIDER_PACKAGE))
      .map(({ name }) => name);
    expect(importers).toEqual([OAUTH_PROVIDER_FILE]);
  });

  it('names the Workers-only module the library imports in one file and imports it from none', () => {
    // The stand-in that lets the library load on Bun is registered, never imported: no source file may import the
    // Workers runtime, and exactly one may even name it.
    const naming = sources.filter(({ text }) => text.includes(WORKERS_RUNTIME_MODULE)).map(({ name }) => name);
    expect(naming).toEqual([OAUTH_PROVIDER_FILE]);
    for (const { name, text } of sources) {
      expect(`${name}:${specifiersOf(text).includes(WORKERS_RUNTIME_MODULE)}`).toBe(`${name}:false`);
    }
  });
});

describe('the scanner reaches every source file and every way of loading code', () => {
  it('walks nested directories and every source extension, not just the top level', () => {
    const root = fixture({
      'clean.ts': "import { join } from 'node:path';\n",
      'nested/deep/leak.ts': "import { sendMail } from '@zmcp/core';\n",
      'nested/leak.mts': "export { x } from '@zmcp/auth';\n",
      'nested/leak.js': "import { env } from 'cloudflare:workers';\n",
      'nested/leak.mjs': "const m = require('wrangler');\n",
      'nested/leak.cjs': "import { gate } from '../../apps/mcp/src/principal';\n",
      'nested/leak.tsx': "import { a } from '@zmcp/dashboard';\n",
    });
    try {
      expect(
        sourceFiles(root)
          .map((file) => file.slice(root.length + 1))
          .sort(),
      ).toEqual([
        'clean.ts',
        'nested/deep/leak.ts',
        'nested/leak.cjs',
        'nested/leak.js',
        'nested/leak.mjs',
        'nested/leak.mts',
        'nested/leak.tsx',
      ]);
      const offences = scanTree(root);
      expect(offences.length).toBe(6);
      expect(offences.join('\n')).toContain('nested/deep/leak.ts');
      expect(offences.join('\n')).toContain('nested/leak.cjs');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a relative import that climbs out of the source tree, and absolute or URL specifiers', () => {
    for (const specifier of [
      '../src/other',
      '../../apps/mcp/src/index',
      '/etc/passwd',
      'file:///tmp/x.js',
      'https://evil.example/x.js',
    ]) {
      expect(forbidden(specifier)).not.toBeNull();
    }
    for (const specifier of ['@zmcp/mcp-core', './auth', 'node:fs', 'bun']) expect(forbidden(specifier)).toBeNull();
  });

  it("reads a relative import from the importing file's own folder: inside src/ is the app's own file, outside is not", () => {
    for (const [specifier, file] of [
      ['./store', 'oauth/authenticator.ts'],
      ['../auth', 'oauth/authenticator.ts'],
      ['../config', 'oauth/registration.ts'],
      ['../../auth', 'a/b/c.ts'],
      ['./auth', 'server.ts'],
    ] as const) {
      expect(`${file} ${specifier}: ${forbidden(specifier, file)}`).toBe(`${file} ${specifier}: null`);
    }
    for (const [specifier, file] of [
      // One step too far from a nested file, and any step up from a top-level one, leaves src/.
      ['../../auth', 'oauth/authenticator.ts'],
      ['../auth', 'server.ts'],
      ['../../../x', 'a/b/c.ts'],
      ['../../apps/mcp/src/index', 'oauth/authenticator.ts'],
      ['../../../packages/core/src/index', 'oauth/authenticator.ts'],
      // Climbing out and back in by name is still a path that leaves the tree.
      ['../../src/oauth/store', 'oauth/authenticator.ts'],
    ] as const) {
      expect(forbidden(specifier, file)).not.toBeNull();
    }
  });

  it('allows the OAuth provider library from its one file and from nowhere else', () => {
    expect(forbidden(OAUTH_PROVIDER_PACKAGE, OAUTH_PROVIDER_FILE)).toBeNull();
    for (const file of [
      undefined,
      'server.ts',
      'oauth/authenticator.ts',
      'oauth/runtime.tsx',
      'nested/oauth/runtime.ts',
    ]) {
      expect(forbidden(OAUTH_PROVIDER_PACKAGE, file)).not.toBeNull();
    }
  });

  it('keeps every other Cloudflare package, the Workers runtime and wrangler out, wherever they are imported', () => {
    for (const specifier of [
      WORKERS_RUNTIME_MODULE,
      'cloudflare:sockets',
      '@cloudflare/workers-types',
      '@cloudflare/workers-oauth-provider/dist/oauth-provider.js',
      '@cloudflare/vitest-plugin',
      'wrangler',
    ]) {
      expect(forbidden(specifier, OAUTH_PROVIDER_FILE)).not.toBeNull();
      expect(forbidden(specifier, 'server.ts')).not.toBeNull();
    }
  });

  it('applies the one-file rule to a scanned tree', () => {
    const root = fixture({
      [OAUTH_PROVIDER_FILE]: `const library = await import('${OAUTH_PROVIDER_PACKAGE}');\n`,
      'oauth/other.ts': `import type * as Library from '${OAUTH_PROVIDER_PACKAGE}';\n`,
      'server.ts': `export { WorkerEntrypoint } from '${WORKERS_RUNTIME_MODULE}';\n`,
    });
    try {
      const offences = scanTree(root);
      expect(offences.length).toBe(2);
      expect(offences.join('\n')).toContain('oauth/other.ts');
      expect(offences.join('\n')).toContain('server.ts');
      expect(offences.join('\n')).not.toContain(`${OAUTH_PROVIDER_FILE}:`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['a computed import', "const name = 'x'; await import(name);"],
    // The placeholder is assembled from its parts so the fixture reads as a template literal without being one here.
    ['a template import', ['await import(`./', '$', '{name}.ts`);'].join('')],
    ['a concatenated require', "require('./' + name);"],
    ['a computed require', 'require(specifier);'],
    [
      'a createRequire',
      "import { createRequire } from 'node:module'; const r = createRequire(import.meta.url); r('@zmcp/core');",
    ],
    ['import.meta.require', 'import.meta.require(name);'],
  ])('flags %s', (_name, source) => {
    expect(nonLiteralLoads(source).length).toBe(1);
  });

  it('does not flag a literal import, a literal require, or import.meta.url', () => {
    const clean =
      "import { a } from './a';\nconst b = await import('./b');\nconst c = require('node:path');\nconst u = import.meta.url;\n";
    expect(nonLiteralLoads(clean)).toEqual([]);
  });

  it.each([
    ['findTool(...).run', "const tool = findTool('zotero_search'); await tool.run(env, args, signal, access);"],
    ['a catalog lookup run', 'await toolCatalog().find((t) => t.name === name)?.run(env, args, signal, access);'],
    ['a run on a destructured tool', 'const { run } = findTool(name)!; await run(env, args, signal, access);'],
  ])('flags a direct tool run: %s', (_name, source) => {
    expect(directToolRuns(source).length).toBeGreaterThanOrEqual(1);
  });

  it('does not flag handleMcpPost, a comment about findTool, or an unrelated .run(', () => {
    const clean = [
      '// the core calls findTool and tool.run; this host never does',
      'const response = await handleMcpPost(bounded, coreEnv);',
      'const result = await store.sweepExpired();',
      'await sweeper.first;',
    ].join('\n');
    expect(directToolRuns(clean)).toEqual([]);
  });
});
