import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import manifest from '../package.json';
import { directToolRuns, forbidden, nonLiteralLoads, scanTree, sourceFiles, specifiersOf } from './helpers/scan';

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
        const why = forbidden(specifier);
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

  it('declares the MCP core as its only workspace dependency, and no Cloudflare package', () => {
    const declared = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(declared.filter((name) => name.startsWith('@zmcp/'))).toEqual(['@zmcp/mcp-core']);
    expect(declared.filter((name) => name.includes('cloudflare') || name === 'wrangler')).toEqual([]);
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
