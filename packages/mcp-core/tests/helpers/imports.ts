/**
 * The scanner behind `boundary.test.ts`, kept apart because a test file may not export, and the test that proves
 * the scanner recognises an offence has to import it.
 */

/** Every module specifier a source file imports, re-exports or loads dynamically. */
export function specifiersOf(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\b(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
    /\brequire\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1] !== undefined) found.push(match[1]);
    }
  }
  return found;
}

/** Why a specifier is not allowed in the core, or null when it is. */
export function forbidden(specifier: string): string | null {
  if (specifier.startsWith('@zmcp/')) return 'a workspace package (the core depends on none)';
  if (/(^|\/)apps\//.test(specifier)) return 'an app';
  if (/(^|\/)\.\.(\/|$)/.test(specifier)) return 'a path outside src/';
  if (specifier.startsWith('/')) return 'an absolute path';
  if (specifier.startsWith('cloudflare:') || specifier.startsWith('@cloudflare/'))
    return 'the Cloudflare runtime (a host binds that, the core does not)';
  return null;
}
