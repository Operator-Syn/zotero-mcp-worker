import { describe, expect, it } from 'vitest';
import manifest from '../package.json';
import { forbidden, specifiersOf } from './helpers/imports';

/**
 * The core must be importable by a Bun server that has none of the hosted service: no tenants, no D1, no mail, no
 * donations. This file is the proof that it stays that way. A new hosted dependency fails here, in the pull request
 * that adds it, rather than in a self-hosted image that cannot start.
 */

const sources = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<
  string,
  string
>;

describe('the core imports no business code', () => {
  it('sees the source it is meant to police', () => {
    const names = Object.keys(sources);
    expect(names.length).toBeGreaterThanOrEqual(7);
    expect(names).toContain('../src/tools.ts');
    expect(names).toContain('../src/index.ts');
  });

  it('imports nothing from an app, from @zmcp/*, from outside src/ or from the Workers runtime', () => {
    const offences: string[] = [];
    for (const [file, source] of Object.entries(sources)) {
      for (const specifier of specifiersOf(source)) {
        const why = forbidden(specifier);
        if (why !== null) offences.push(`${file} imports "${specifier}": ${why}`);
      }
    }
    expect(offences).toEqual([]);
  });

  it('resolves every relative import to a module inside the core', () => {
    const present = new Set(Object.keys(sources).map((file) => file.replace(/^\.\.\/src\//, '').replace(/\.ts$/, '')));
    const missing: string[] = [];
    for (const [file, source] of Object.entries(sources)) {
      for (const specifier of specifiersOf(source)) {
        if (!specifier.startsWith('./')) continue;
        if (!present.has(specifier.slice(2))) missing.push(`${file} imports "${specifier}", which is not in src/`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('declares no workspace package as a dependency', () => {
    const declared = [
      ...Object.keys((manifest as { devDependencies?: Record<string, string> }).devDependencies ?? {}),
      ...Object.keys((manifest as { dependencies?: Record<string, string> }).dependencies ?? {}),
      ...Object.keys((manifest as { peerDependencies?: Record<string, string> }).peerDependencies ?? {}),
    ];
    expect(declared.filter((name) => name.startsWith('@zmcp/'))).toEqual([]);
  });

  it('does recognise an offence when one is written', () => {
    const sample = [
      "import { createFileLink } from './filelinks';",
      "import { FileLinksRepository } from '@zmcp/core';",
      "export { handle } from '../../apps/mcp/src/index';",
      "const lazy = await import('@zmcp/auth');",
      "import type { D1Database } from 'cloudflare:workers';",
      'const ticked = await import(`@zmcp/dashboard`);',
      "import parent from '..';",
    ].join('\n');
    const flagged = specifiersOf(sample).filter((specifier) => forbidden(specifier) !== null);
    expect(flagged.sort()).toEqual([
      '..',
      '../../apps/mcp/src/index',
      '@zmcp/auth',
      '@zmcp/core',
      '@zmcp/dashboard',
      'cloudflare:workers',
    ]);
  });
});
