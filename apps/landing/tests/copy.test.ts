import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Copy does not join phrases with a middle dot (issue #123): it reads as filler. A comma joins phrases of one thought, a
 * colon or parentheses let one part label the other, and a page title takes a pipe. What this refuses is the dot standing
 * alone between two things, as `a · b`, written as a character, `&middot;`, `&#183;` or `\u00b7`. A dot inside a word or a
 * sum (`2·core²`), a row of leader dots and a placeholder glyph are not separators and pass.
 */
const SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
const GENERATED = new Set(['routeTree.gen.ts']);
const SEPARATOR = /(?<=\s)\u00b7(?=\s)|&middot;|&#183;|&#xb7;|\\u00b7/i;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(tsx?|css)$/.test(entry.name) && !GENERATED.has(entry.name) ? [path] : [];
  });
}

describe('copy has no middle dot between phrases', () => {
  it('recognises the shapes it is there to refuse, and lets the harmless dots through', () => {
    for (const bad of [
      '134 requests \u00b7 8 scanned pages',
      "{' \u00b7 '}",
      'a &middot; b',
      'a &#183; b',
      'a \\u00b7 b',
    ]) {
      expect(SEPARATOR.test(bad), bad).toBe(true);
    }
    for (const fine of [
      '2\u00b7core\u00b2',
      '\u00b7\u00b7\u00b7\u00b7\u00b7\u00b7',
      "return '\u00b7';",
      'a, b',
      'Title | Eisora',
    ]) {
      expect(SEPARATOR.test(fine), fine).toBe(false);
    }
  });

  it('finds none in the landing page source', () => {
    const files = sources(SOURCE);
    expect(files.length).toBeGreaterThan(10);
    const offenders = files.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          SEPARATOR.test(line) ? [`${file.slice(SOURCE.length + 1)}:${index + 1}: ${line.trim().slice(0, 90)}`] : [],
        ),
    );
    expect(offenders).toEqual([]);
  });
});
