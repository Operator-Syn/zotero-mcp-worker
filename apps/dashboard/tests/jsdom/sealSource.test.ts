import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ribbonOutline, SEAL, SEAL_ARC_POINTS, SEAL_PLACEMENT, waxProfile } from '~/lib/seal';

/**
 * The seal is modelled in Sculta and rebuilt from its numbers in the scene, so the repository's `.sculta` file is the one
 * description of the object. This holds the two together: a number changed in the model and not in `src/lib/seal.ts` — or
 * the other way round — fails here rather than as a seal that quietly does not match its model.
 */
const SOURCE = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../src/three/seal.sculta'), 'utf8');

function scalar(name: string): number {
  const match = SOURCE.match(new RegExp(`^${name} = (-?[0-9.]+)$`, 'm'));
  if (match === null) throw new Error(`seal.sculta no longer declares ${name} = <number>`);
  return Number(match[1]);
}

describe('the seal in the repository and the seal in the scene', () => {
  it.each([
    ['seal_r', SEAL.sealR],
    ['seal_h', SEAL.sealH],
    ['ring_r', SEAL.ringR],
    ['ring_t', SEAL.ringT],
    ['tuck', SEAL.tuck],
    ['ribbon_w', SEAL.ribbonW],
    ['ribbon_h', SEAL.ribbonH],
    ['ribbon_t', SEAL.ribbonT],
  ])('models %s the same', (name, expected) => {
    expect(scalar(name)).toBe(expected);
  });

  it('revolves the very profile the scene rebuilds, coefficient for coefficient', () => {
    // The profile is seven numbers written as expressions of the two scalars, so a coefficient changed on one side only is
    // the drift this catches: read the model's list, evaluate it with the model's scalars, compare.
    const line = SOURCE.slice(SOURCE.indexOf('wax = revolve(['), SOURCE.indexOf('segs=48'));
    const pairs = [...line.matchAll(/\(([^(),]+),\s*([^()]+)\)/g)].map(([, r, z]) => [r ?? '', z ?? ''] as const);
    expect(pairs).toHaveLength(7);
    const value = (expression: string, name: 'seal_r' | 'seal_h'): number => {
      const unit = scalar(name);
      const trimmed = expression.trim();
      if (trimmed === name) return unit;
      const product = trimmed.match(new RegExp(`^(?:${name} \\* )?([0-9.]+)$`));
      if (product === null) throw new Error(`cannot read ${name} expression: ${expression}`);
      return trimmed.includes('*') ? unit * Number(product[1]) : Number(product[1]);
    };
    const model = pairs.map(([r, z]) => ({ r: value(r, 'seal_r'), z: value(z, 'seal_h') }));
    expect(model).toEqual(waxProfile());
  });

  it('stands the seal on the label, in front of it, rather than floating behind the card', () => {
    // The scene cannot be drawn in a test, so this holds the one thing a browser run established (2026-12-21): placed at the
    // panel's face the seal is half-hidden behind the card, so it is placed on the label's face plus `lift`.
    const scene = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../src/three/cabinetScene.ts'),
      'utf8',
    );
    expect(scene).toMatch(
      /seal\.position\.set\(SEAL_PLACEMENT\.x, SEAL_PLACEMENT\.y, frontFace \+ CABINET\.labelT \+ SEAL_PLACEMENT\.lift\)/,
    );
    expect(SEAL_PLACEMENT.lift).toBeGreaterThan(0);
  });

  it('is still wax on a ribbon: the model revolves a profile, cuts the stamped ring, and extrudes an outline', () => {
    expect(SOURCE).toMatch(/^wax = revolve\(/m);
    expect(SOURCE).toMatch(/^ {2}\| cut\(torus\(ring_r, ring_t/m);
    expect(SOURCE).toMatch(/^ribbon = extrude2d\(/m);
  });

  it('draws its ribbon with the same number of points it declares', () => {
    expect(SOURCE).toContain(`for i in range(${SEAL_ARC_POINTS})`);
  });

  it('rebuilds the same silhouette the model revolves', () => {
    const profile = waxProfile();
    // Seven points, from the drawer's surface to the top of the dome, never wider than the wax and never below it.
    expect(profile).toHaveLength(7);
    expect(profile[0]).toEqual({ r: 0, z: 0 });
    expect(profile.at(-1)).toEqual({ r: 0, z: SEAL.sealH });
    for (const point of profile) {
      expect(point.r).toBeLessThanOrEqual(SEAL.sealR);
      expect(point.r).toBeGreaterThanOrEqual(0);
      expect(point.z).toBeGreaterThanOrEqual(0);
      expect(point.z).toBeLessThanOrEqual(SEAL.sealH);
    }
  });

  it('hugs the rim: no point of the ribbon stands outside the wax where it meets it, and the notch is cut', () => {
    const outline = ribbonOutline();
    const arc = outline.slice(0, SEAL_ARC_POINTS);
    expect(arc).toHaveLength(SEAL_ARC_POINTS);
    for (const point of arc) {
      expect(Math.hypot(point.x, point.y)).toBeLessThanOrEqual(SEAL.sealR);
    }
    // The tail is a notch, not a taper: the middle hangs shorter than the two corners.
    const tail = outline.slice(SEAL_ARC_POINTS);
    expect(tail).toHaveLength(3);
    expect(tail[1]?.y).toBeGreaterThan(tail[0]?.y ?? 0);
    expect(tail[1]?.x).toBe(0);
  });
});
