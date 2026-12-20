import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * three.js is about 190 kB gzipped for the client and, if the server build can reach it, 1.9 MB added to the Worker. The
 * page renders on a Worker, so the rule is structural, and the same one `apps/landing` keeps: the library lives in
 * `src/three/`, and the rest of the app reaches that folder only through a dynamic import that the server build drops, or
 * for types.
 */
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const THREE_DIR = join(SRC, 'three');

function walk(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return walk(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

const outside = walk(SRC).filter((path) => !path.startsWith(`${THREE_DIR}/`));
const name = (path: string) => relative(SRC, path);

const IMPORTS_THREE_PACKAGE = /(?:from\s+|import\s*\(\s*|import\s+)['"]three(?:\/[^'"]*)?['"]/;
const STATIC_IMPORT_OF_SCENE =
  /^\s*import\s+(?!type\b)[^;]*?from\s+['"](?:~\/three|(?:\.\.?\/)+three)(?:\/[^'"]*)?['"]/m;
const DYNAMIC_IMPORT_OF_SCENE = /import\s*\(\s*['"](?:~\/three|(?:\.\.?\/)+three)(?:\/[^'"]*)?['"]\s*\)/;

describe('the three.js boundary', () => {
  it('sees the source tree it is meant to guard', () => {
    expect(outside.length).toBeGreaterThan(15);
  });

  it('keeps the three package out of every file outside src/three', () => {
    const offenders = outside.filter((path) => IMPORTS_THREE_PACKAGE.test(readFileSync(path, 'utf8'))).map(name);
    expect(offenders).toEqual([]);
  });

  it('never imports the scene code statically from outside src/three: only `import type` is allowed', () => {
    const offenders = outside.filter((path) => STATIC_IMPORT_OF_SCENE.test(readFileSync(path, 'utf8'))).map(name);
    expect(offenders).toEqual([]);
  });

  it('imports the scene dynamically only in a file that gates it behind import.meta.env.SSR', () => {
    const offenders = outside
      .filter((path) => {
        const source = readFileSync(path, 'utf8');
        return DYNAMIC_IMPORT_OF_SCENE.test(source) && !source.includes('import.meta.env.SSR');
      })
      .map(name);
    expect(offenders).toEqual([]);
  });

  it('has exactly one place that asks for the scene, so the chunk has one door', () => {
    const askers = outside.filter((path) => DYNAMIC_IMPORT_OF_SCENE.test(readFileSync(path, 'utf8'))).map(name);
    expect(askers).toEqual(['components/CabinetStrip.tsx']);
  });
});

describe('the boundary check itself', () => {
  it('recognises the shapes it exists to catch', () => {
    expect(IMPORTS_THREE_PACKAGE.test("import { Scene } from 'three';")).toBe(true);
    expect(IMPORTS_THREE_PACKAGE.test("const three = await import('three');")).toBe(true);
    expect(
      IMPORTS_THREE_PACKAGE.test(
        "import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';",
      ),
    ).toBe(true);
    expect(IMPORTS_THREE_PACKAGE.test("import { threeSheets } from '~/lib/cabinet';")).toBe(false);
    expect(STATIC_IMPORT_OF_SCENE.test("import { startCabinet } from '~/three/cabinetScene';")).toBe(true);
    expect(STATIC_IMPORT_OF_SCENE.test("import { startCabinet } from '../three/cabinetScene';")).toBe(true);
    expect(STATIC_IMPORT_OF_SCENE.test("import type { CabinetHandle } from '~/three/cabinetScene';")).toBe(false);
    expect(DYNAMIC_IMPORT_OF_SCENE.test("const m = await import('~/three/cabinetScene');")).toBe(true);
    expect(DYNAMIC_IMPORT_OF_SCENE.test("const m = await import('~/lib/cabinet');")).toBe(false);
  });
});
