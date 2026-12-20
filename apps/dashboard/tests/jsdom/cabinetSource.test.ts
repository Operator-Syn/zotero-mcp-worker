import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BODY_D, BODY_H, BODY_W, CABINET, FLAG_PITCH, PITCH, SOURCE_NAMES, slotY, Y0 } from '~/lib/cabinet';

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
    expect(declared.size).toBeGreaterThanOrEqual(19);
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
    expect(PITCH).toBeCloseTo(num('drawer_h') + num('gap'), 10);
    expect(BODY_W).toBeCloseTo(num('drawer_w') + 2 * num('gap'), 10);
    expect(BODY_H).toBeCloseTo(num('count') * num('drawer_h') + (num('count') + 1) * num('gap'), 10);
    expect(BODY_D).toBeCloseTo(num('drawer_d') + num('front_t'), 10);
    expect(Y0).toBeCloseTo(((num('count') - 1) * (num('drawer_h') + num('gap'))) / 2, 10);
    expect(FLAG_PITCH).toBeCloseTo(num('flag_w') + num('flag_gap'), 10);
    // And the source's own derived lines are still the formulas this test restates, or it would pass against a rewrite.
    expect(SOURCE).toMatch(/^pitch = drawer_h \+ gap$/m);
    expect(SOURCE).toMatch(/^body_w = drawer_w \+ 2 \* gap$/m);
    expect(SOURCE).toMatch(/^body_h = count \* drawer_h \+ \(count \+ 1\) \* gap$/m);
    expect(SOURCE).toMatch(/^body_d = drawer_d \+ front_t$/m);
    expect(SOURCE).toMatch(/^z0 = \(count - 1\) \* pitch \/ 2$/m);
    expect(SOURCE).toMatch(/^flag_pitch = flag_w \+ flag_gap$/m);
  });

  it('stacks the drawers down the column, not across it, the way the scene does', () => {
    // The scene's slotY(i) is the source's z0 - i * pitch (Sculta's Z is the scene's Y); a rewrite to a row would pass the
    // scalars above and still not match the code.
    expect(SOURCE.match(/z0 - i \* pitch/g)?.length).toBeGreaterThanOrEqual(5);
    expect(SOURCE).not.toMatch(/z0 \+ i/);
    expect(SOURCE).not.toMatch(/x0 \+ i \* pitch/);
    expect(slotY(0)).toBeCloseTo(Y0, 10);
    expect(slotY(CABINET.count - 1)).toBeCloseTo(-Y0, 10);
    expect(slotY(0) - slotY(1)).toBeCloseTo(PITCH, 10);
  });

  it('keeps the numbers it uses inside expressions as named scalars, not as literals the code cannot see', () => {
    expect(SOURCE).toContain('bevel(vertical, bevel_r');
    expect(SOURCE).toContain('cyl(handle_r, handle_w');
    expect(SOURCE).toContain('box(label_w, label_t, label_h)');
    expect(SOURCE).toContain('box(flag_w, flag_t, flag_h)');
  });
});
