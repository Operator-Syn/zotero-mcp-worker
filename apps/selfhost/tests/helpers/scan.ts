/**
 * The scanner behind `boundary.test.ts`, kept apart because a test file may not export and the test that proves the
 * scanner recognises an offence has to import it (the same arrangement as `packages/mcp-core/tests/helpers/imports.ts`).
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Every module specifier a source file imports, re-exports or loads dynamically with a literal. */
export function specifiersOf(source: string): string[] {
  const patterns = [
    /\b(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
    /\brequire\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
  ];
  return patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1] ?? ''));
}

/** Why a specifier is not allowed here, or null. Only the MCP core, Node and Bun built-ins and this app's own files pass. */
export function forbidden(specifier: string): string | null {
  if (specifier === '@zmcp/mcp-core') return null;
  if (specifier.startsWith('@zmcp/'))
    return 'a workspace package other than the MCP core (accounts, D1, mail and donations live there)';
  if (/(^|\/)apps\//.test(specifier) || /(^|\/)packages\//.test(specifier)) return 'another workspace by path';
  if (specifier.startsWith('cloudflare:') || specifier.startsWith('@cloudflare/')) return 'the Cloudflare runtime';
  if (specifier.startsWith('./')) return null;
  if (specifier.startsWith('node:') || specifier === 'bun') return null;
  return 'a package the app does not declare';
}

/** Every `.ts` file directly inside `root`. */
export function sourceFiles(root: string): string[] {
  return readdirSync(root)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(root, name));
}

/** Every offence in the tree under `root`, one line each. */
export function scanTree(root: string): string[] {
  return sourceFiles(root).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    return specifiersOf(text).flatMap((specifier) => {
      const why = forbidden(specifier);
      return why === null ? [] : [`${file}: imports "${specifier}": ${why}`];
    });
  });
}
