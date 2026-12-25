/**
 * The scanner behind `boundary.test.ts`, kept apart because a test file may not export and the test that proves the
 * scanner recognises an offence has to import it (the same arrangement as `packages/mcp-core/tests/helpers/imports.ts`).
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';

/**
 * The one package this app takes from Cloudflare: the OAuth library `apps/auth` runs. It needs no Cloudflare account or
 * service, only a stand-in for one module the Workers runtime provides, and only `OAUTH_PROVIDER_FILE` may import it, so
 * the rest of `src/` still sees no Cloudflare at all (`docs/security/02-oauth.md`).
 */
export const OAUTH_PROVIDER_PACKAGE = '@cloudflare/workers-oauth-provider';
/** The only file, relative to `src/`, that may import the provider or name the module it needs a stand-in for. */
export const OAUTH_PROVIDER_FILE = 'oauth/runtime.ts';
/** The module only the Workers runtime has. Never imported here; the one file above registers a stand-in for it. */
export const WORKERS_RUNTIME_MODULE = 'cloudflare:workers';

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

/**
 * Why a specifier is not allowed in `file` (relative to `src/`), or null. Only the MCP core, Node and Bun built-ins, this
 * app's own files and, from `OAUTH_PROVIDER_FILE` alone, the OAuth provider library pass.
 */
export function forbidden(specifier: string, file?: string): string | null {
  if (specifier === '@zmcp/mcp-core') return null;
  if (specifier.startsWith('@zmcp/'))
    return 'a workspace package other than the MCP core (accounts, D1, mail and donations live there)';
  if (/(^|\/)apps\//.test(specifier) || /(^|\/)packages\//.test(specifier)) return 'another workspace by path';
  if (specifier === OAUTH_PROVIDER_PACKAGE) {
    return file === OAUTH_PROVIDER_FILE
      ? null
      : `the OAuth provider library, which only ${OAUTH_PROVIDER_FILE} may import`;
  }
  if (specifier.startsWith('cloudflare:') || specifier.startsWith('@cloudflare/') || specifier === 'wrangler') {
    return 'the Cloudflare runtime';
  }
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    // Read from the importing file's own folder: a file inside `src/` is the app's own, and a path that leaves it, by
    // a `..` too many or by climbing out and back in by name, is another workspace under a different spelling.
    const resolved = posix.normalize(posix.join(posix.dirname(file ?? '.'), specifier));
    return resolved === '..' || resolved.startsWith('../') ? 'a file outside the source tree' : null;
  }
  if (specifier.startsWith('node:') || specifier === 'bun') return null;
  return 'a package the app does not declare';
}

/** The source extensions the scanner reads. */
export const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;

/**
 * Blank out comments and the insides of string literals, keeping line breaks and the quote characters, so a call is
 * only seen where code is and a literal argument still starts with its quote.
 */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (comment, lead: string) => lead + ' '.repeat(comment.length - lead.length))
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, (literal) => {
      const quote = literal[0] ?? "'";
      // Keep `${` and `}` in a template so an interpolation stays visible; blank everything else inside.
      const inner = literal.slice(1, -1).replace(/[^\n${}]/g, ' ');
      return quote + inner + quote;
    });
}

/** The text between the parenthesis at `open` and its match, or null when it is never closed. */
function argumentAt(code: string, open: number): string | null {
  let depth = 1;
  for (let index = open; index < code.length; index += 1) {
    const char = code[index];
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return code.slice(open, index);
    }
  }
  return null;
}

/** `import(` or `require(` whose argument is not a plain string literal: a computed load the specifier scan cannot see. */
export function nonLiteralLoads(source: string): string[] {
  const code = codeOnly(source);
  const found: string[] = [];
  // `import(` and `require(` with anything but a literal first argument; `import.meta` is not a call.
  for (const match of code.matchAll(/(?<![.\w$])(?:import|require)\s*\(/g)) {
    const open = (match.index ?? 0) + match[0].length;
    const argument = argumentAt(code, open);
    if (argument === null) continue;
    // A literal is one quoted string and nothing else: `'./' + name` starts with a quote and is still computed.
    const quote = argument[0];
    const literal = quote === "'" || quote === '"' || quote === '`';
    const close = literal ? argument.indexOf(quote, 1) : -1;
    const rest = close === -1 ? '' : argument.slice(close + 1).trim();
    const interpolated = quote === '`' && argument.slice(1, close).includes('${');
    if (!literal || close === -1 || interpolated || (rest !== '' && rest !== ',')) {
      found.push(`computed load: ${match[0].trim()}${argument.trim().slice(0, 40)}`);
    }
  }
  // A require built at run time: `createRequire(...)` or `import.meta.require(...)`.
  for (const match of code.matchAll(/\bcreateRequire\s*\(|\bimport\.meta\.require\s*\(/g)) {
    found.push(`runtime require: ${match[0].trim()}`);
  }
  return found;
}

/** A direct run of a tool outside the core: `findTool`, or any `.run(` call. */
export function directToolRuns(source: string): string[] {
  const code = codeOnly(source);
  const found: string[] = [];
  if (/\bfindTool\b/.test(code)) found.push('names findTool');
  if (/\btoolCatalog\b/.test(code)) found.push('names toolCatalog');
  for (const match of code.matchAll(/\.run\s*\(/g)) found.push(`calls .run(: ${match[0]}`);
  return found;
}

/** Every source file under `root`, at any depth, in the extensions the scanner reads. */
export function sourceFiles(root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    if (!SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) continue;
    found.push(join(entry.parentPath, entry.name));
  }
  return found.sort();
}

/** Every offence in the tree under `root`, one line each. */
export function scanTree(root: string): string[] {
  return sourceFiles(root).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    const name = relative(root, file).split(sep).join('/');
    return specifiersOf(text).flatMap((specifier) => {
      const why = forbidden(specifier, name);
      return why === null ? [] : [`${file}: imports "${specifier}": ${why}`];
    });
  });
}
