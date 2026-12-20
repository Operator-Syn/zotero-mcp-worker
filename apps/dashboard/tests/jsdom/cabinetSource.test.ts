import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BODY_D, BODY_H, BODY_W, CABINET, PITCH, SOURCE_NAMES, X0 } from '~/lib/cabinet';

/**
 * The cabinet is modelled in Sculta and re-derived by the scene from `~/lib/cabinet`. Two copies of one set of numbers
 * drift silently, so this reads the Sculta source's own lines and fails when either side moves alone.
 */
// A path from the module's own location, as a string: the jsdom `URL` class is not the one `fileURLToPath` wants.
const SOURCE = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../src/three/cabinet.sculta'), 'utf8');

/** Every `name = number` line of the source, which is the whole set of scalars it declares. */
function scalars(source: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const match of source.matchAll(/^([a-z_][a-z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?)\s*$/gm)) {
    const [, key = '', value = ''] = match;
    found.set(key, Number(value));
  }
  return found;
}

const declared = scalars(SOURCE);

describe('the cabinet constants and their Sculta source', () => {
  it('reads the scalars it is meant to compare', () => {
    expect(declared.size).toBeGreaterThanOrEqual(14);
  });

  for (const [key, sourceName] of Object.entries(SOURCE_NAMES)) {
    it(`agrees on ${sourceName}`, () => {
      expect(declared.get(sourceName), `${sourceName} is missing from cabinet.sculta`).toBeDefined();
      expect(CABINET[key as keyof typeof CABINET]).toBe(declared.get(sourceName));
    });
  }

  it('declares no scalar the code does not know, so a new number cannot be added on one side only', () => {
    const known = new Set(Object.values(SOURCE_NAMES));
    const unknown = [...declared.keys()].filter((key) => !known.has(key));
    expect(unknown).toEqual([]);
  });

  it('derives the body the way the source does', () => {
    const num = (key: string) => declared.get(key) ?? Number.NaN;
    const pitch = num('drawer_w') + num('gap');
    expect(PITCH).toBeCloseTo(pitch, 10);
    expect(BODY_W).toBeCloseTo(num('count') * num('drawer_w') + (num('count') + 1) * num('gap'), 10);
    expect(BODY_H).toBeCloseTo(num('drawer_h') + 2 * num('gap'), 10);
    expect(BODY_D).toBeCloseTo(num('drawer_d') + num('front_t'), 10);
    expect(X0).toBeCloseTo((-(num('count') - 1) * pitch) / 2, 10);
    // And the source's own derived lines are still the formulas this test restates, or it would pass against a rewrite.
    expect(SOURCE).toMatch(/^pitch = drawer_w \+ gap$/m);
    expect(SOURCE).toMatch(/^body_w = count \* drawer_w \+ \(count \+ 1\) \* gap$/m);
    expect(SOURCE).toMatch(/^body_h = drawer_h \+ 2 \* gap$/m);
    expect(SOURCE).toMatch(/^body_d = drawer_d \+ front_t$/m);
    expect(SOURCE).toMatch(/^x0 = -\(count - 1\) \* pitch \/ 2$/m);
  });

  it('keeps the numbers it uses inside expressions as named scalars, not as literals the code cannot see', () => {
    expect(SOURCE).toContain('bevel(vertical, bevel_r');
    expect(SOURCE).toContain('cyl(handle_r, handle_w');
    expect(SOURCE).toContain('box(label_w, label_t, label_h)');
  });
});
