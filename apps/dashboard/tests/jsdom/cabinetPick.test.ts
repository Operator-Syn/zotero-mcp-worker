import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * What the cabinet lets a person click. `src/three/cabinetScene.ts` cannot be drawn in a test, so this reads its source and
 * holds the one property a browser run found broken (2026-12-21): a drawer that is out shows its tray mouth, a ray aimed there
 * goes into the tray and not into the front, so the tray has to be part of the clickable set or an open drawer picks nothing
 * over most of its own face and cannot be clicked shut. Shape-level, deliberately: the scene's real proof is a browser run,
 * and this only stops the fix from being deleted by a later edit.
 */
const SCENE = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../src/three/cabinetScene.ts'), 'utf8');

describe('what the cabinet lets a person click', () => {
  it('counts the whole drawer, tray included, so an open one can be clicked anywhere on it', () => {
    expect(SCENE).toMatch(/pickable\.push\(floor, back\)/);
    expect(SCENE).toMatch(/pickable\.push\(sideMesh\)/);
    expect(SCENE).toMatch(/pickable\.push\(front\)/);
    expect(SCENE).toMatch(/pickable\.push\(card\)/);
    // The flags stand on the front and are clicked with it.
    expect(SCENE).toMatch(/pickable\.push\(mesh\)/);
  });

  it('only ever answers from that set, so nothing unpickable can be reported as a drawer', () => {
    const pick = SCENE.slice(SCENE.indexOf('    pick(clientX, clientY)'), SCENE.indexOf('    resize()'));
    expect(pick).toContain('raycaster.intersectObjects(');
    expect(pick).toContain('slot.pickable');
    // The lookup must resolve the hit back to its slot, or a click answers null while the scene is lit.
    expect(pick).toContain('slots.findIndex(');
    expect(pick).toContain('pickable.includes(');
  });
});
