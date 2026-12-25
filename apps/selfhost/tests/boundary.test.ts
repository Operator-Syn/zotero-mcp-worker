import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import manifest from '../package.json';

/**
 * A single-user server has no accounts, no D1, no donations, no mail and no quotas, and it must start on a machine that
 * has none of them. This file is the proof that it stays that way: a new hosted dependency fails here, in the pull
 * request that adds it, rather than in an image that cannot start.
 */

const SRC = join(import.meta.dir, '..', 'src');
const sources = readdirSync(SRC)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => ({ name, text: readFileSync(join(SRC, name), 'utf8') }));

/** Every module specifier a source file imports, re-exports or loads dynamically. */
function specifiersOf(source: string): string[] {
  const patterns = [
    /\b(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
    /\brequire\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
  ];
  return patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1] ?? ''));
}

/** Why a specifier is not allowed here, or null. Only the MCP core, Node and Bun built-ins and this app's own files pass. */
function forbidden(specifier: string): string | null {
  if (specifier === '@zmcp/mcp-core') return null;
  if (specifier.startsWith('@zmcp/'))
    return 'a workspace package other than the MCP core (accounts, D1, mail and donations live there)';
  if (/(^|\/)apps\//.test(specifier) || /(^|\/)packages\//.test(specifier)) return 'another workspace by path';
  if (specifier.startsWith('cloudflare:') || specifier.startsWith('@cloudflare/')) return 'the Cloudflare runtime';
  if (specifier.startsWith('./')) return null;
  if (specifier.startsWith('node:') || specifier === 'bun') return null;
  return 'a package the app does not declare';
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

  it('declares the MCP core as its only workspace dependency, and no Cloudflare package', () => {
    const declared = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(declared.filter((name) => name.startsWith('@zmcp/'))).toEqual(['@zmcp/mcp-core']);
    expect(declared.filter((name) => name.includes('cloudflare') || name === 'wrangler')).toEqual([]);
  });

  it('copies no tool logic: the only route to the tools is handleMcpPost', () => {
    const server = readFileSync(join(SRC, 'server.ts'), 'utf8');
    expect(server).toContain('handleMcpPost');
    for (const { name, text } of sources) {
      expect(`${name}:${/zotero_[a-z_]+/.test(text)}`).toBe(`${name}:false`);
    }
  });

  it('does recognise an offence when one is written', () => {
    const sample = [
      "import { sendMail } from '@zmcp/core';",
      "import { gate } from '../../apps/mcp/src/principal';",
      "import { env } from 'cloudflare:workers';",
      "export { x } from '@zmcp/auth';",
      "const lazy = await import('wrangler');",
    ].join('\n');
    expect(
      specifiersOf(sample)
        .map(forbidden)
        .filter((why) => why !== null).length,
    ).toBe(5);
    expect(
      specifiersOf("import { handleMcpPost } from '@zmcp/mcp-core';\nimport { join } from 'node:path';").map(forbidden),
    ).toEqual([null, null]);
  });
});
