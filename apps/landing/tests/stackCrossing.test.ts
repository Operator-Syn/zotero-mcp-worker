import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT, type Layout, SHEET_COUNT, sheetPose } from '~/lib/stack';
import { DESKTOP_ASPECT, DESKTOP_SHEET_SCALE, layoutFor } from '~/lib/stackLayout';

/**
 * No two sheets may pass through each other. The scene draws with a depth buffer, so where one sheet's surface crosses
 * another's the picture has a hard, straight seam (a corner "cut" by a neighbour). Sheets of the same side of the page
 * overlap on screen, and the depth of a sheet that has been read and of one still to come change at different rates,
 * so their order swaps at some scroll position: that swap must happen where they no longer overlap.
 *
 * This replays `sheetPose`, the vertex curl in `shaders.ts` and the mesh transform and camera in `scene.ts` on a
 * software depth buffer, and for every pair of sheets asks whether A is in front of B somewhere and behind it
 * somewhere else in the region they share. Two surfaces that never touch cannot do both.
 */
const SHEET_WIDTH = 1.1;
const SHEET_HEIGHT = 1.55;
const SEGMENTS_X = 18;
const SEGMENTS_Y = 26;
const CAMERA_Z = 4;
const CURL_PER_BEND = 2.4;
const GRID_X = 160;
const GRID_Y = 120;

/** Cells where a pair has to disagree about which is in front, each way, before it counts as a crossing. */
const CROSSING_CELLS = 3;

const scene = readFileSync(fileURLToPath(new URL('../src/three/scene.ts', import.meta.url)), 'utf8');
const shader = readFileSync(fileURLToPath(new URL('../src/three/shaders.ts', import.meta.url)), 'utf8');

type Vec3 = readonly [number, number, number];
interface Projected {
  readonly ndc: readonly (readonly [number, number])[];
  readonly depth: readonly number[];
}

function rotate([x0, y0, z0]: Vec3, rx: number, ry: number, rz: number): Vec3 {
  let x = x0;
  let y = y0;
  let z = z0;
  let c = Math.cos(rz);
  let s = Math.sin(rz);
  [x, y] = [c * x - s * y, s * x + c * y];
  c = Math.cos(ry);
  s = Math.sin(ry);
  [x, z] = [c * x + s * z, -s * x + c * z];
  c = Math.cos(rx);
  s = Math.sin(rx);
  [y, z] = [c * y - s * z, s * y + c * z];
  return [x, y, z];
}

function project(index: number, focus: number, aspect: number, layout: Layout, scale: number): Projected {
  const pose = sheetPose(index, focus, aspect, layout);
  const k = pose.bend * CURL_PER_BEND;
  const ndc: [number, number][] = [];
  const depth: number[] = [];
  for (let row = 0; row <= SEGMENTS_Y; row += 1) {
    for (let column = 0; column <= SEGMENTS_X; column += 1) {
      let x = -SHEET_WIDTH / 2 + (SHEET_WIDTH * column) / SEGMENTS_X;
      const y = SHEET_HEIGHT / 2 - (SHEET_HEIGHT * row) / SEGMENTS_Y;
      let z = 0;
      if (Math.abs(k) > 1e-4) {
        const angle = k * x;
        x = Math.sin(angle) / k;
        z = (1 - Math.cos(angle)) / k;
      }
      const turned = rotate([x * scale, y * scale, z * scale], pose.rotX, pose.rotY, pose.rotZ);
      const distance = CAMERA_Z - (turned[2] + pose.z);
      ndc.push([(turned[0] + pose.x) / ((distance / CAMERA_Z) * aspect), (turned[1] + pose.y) / (distance / CAMERA_Z)]);
      depth.push(distance);
    }
  }
  return { ndc, depth };
}

function depthBuffer(sheet: Projected): Float32Array {
  const buffer = new Float32Array(GRID_X * GRID_Y).fill(Number.POSITIVE_INFINITY);
  const at = (column: number, row: number) => row * (SEGMENTS_X + 1) + column;
  const triangle = (a: number, b: number, c: number) => {
    const pa = sheet.ndc[a];
    const pb = sheet.ndc[b];
    const pc = sheet.ndc[c];
    if (pa === undefined || pb === undefined || pc === undefined) return;
    const toX = (n: number) => ((n + 1) / 2) * GRID_X;
    const toY = (n: number) => ((1 - n) / 2) * GRID_Y;
    const [ax, ay, bx, by, cx, cy] = [toX(pa[0]), toY(pa[1]), toX(pb[0]), toY(pb[1]), toX(pc[0]), toY(pc[1])];
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
    const maxX = Math.min(GRID_X - 1, Math.ceil(Math.max(ax, bx, cx)));
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy)));
    const maxY = Math.min(GRID_Y - 1, Math.ceil(Math.max(ay, by, cy)));
    const denominator = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(denominator) < 1e-9) return;
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const px = x + 0.5;
        const py = y + 0.5;
        const l1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / denominator;
        const l2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / denominator;
        const l3 = 1 - l1 - l2;
        if (l1 < 0 || l2 < 0 || l3 < 0) continue;
        const d = l1 * (sheet.depth[a] ?? 0) + l2 * (sheet.depth[b] ?? 0) + l3 * (sheet.depth[c] ?? 0);
        const cell = y * GRID_X + x;
        if (d < (buffer[cell] ?? Number.POSITIVE_INFINITY)) buffer[cell] = d;
      }
    }
  };
  for (let row = 0; row < SEGMENTS_Y; row += 1) {
    for (let column = 0; column < SEGMENTS_X; column += 1) {
      triangle(at(column, row), at(column + 1, row), at(column, row + 1));
      triangle(at(column + 1, row), at(column + 1, row + 1), at(column, row + 1));
    }
  }
  return buffer;
}

interface Crossing {
  readonly focus: number;
  readonly pair: readonly [number, number];
}

function crossings(layout: Layout, aspect: number, scale: number, step: number): Crossing[] {
  const found: Crossing[] = [];
  for (let focus = 0; focus <= SHEET_COUNT - 1 + 1e-9; focus += step) {
    const buffers = Array.from({ length: SHEET_COUNT }, (_, index) =>
      depthBuffer(project(index, focus, aspect, layout, scale)),
    );
    for (let a = 0; a < SHEET_COUNT; a += 1) {
      for (let b = a + 1; b < SHEET_COUNT; b += 1) {
        let aFront = 0;
        let bFront = 0;
        const first = buffers[a];
        const second = buffers[b];
        if (first === undefined || second === undefined) continue;
        for (let cell = 0; cell < GRID_X * GRID_Y; cell += 1) {
          const da = first[cell] ?? Number.POSITIVE_INFINITY;
          const db = second[cell] ?? Number.POSITIVE_INFINITY;
          if (!Number.isFinite(da) || !Number.isFinite(db)) continue;
          if (da < db) aFront += 1;
          else bFront += 1;
        }
        if (aFront >= CROSSING_CELLS && bFront >= CROSSING_CELLS)
          found.push({ focus: Math.round(focus * 100) / 100, pair: [a, b] });
      }
    }
  }
  return found;
}

describe('the replay uses the numbers the scene draws with', () => {
  // The constants above are copies: this fails when the scene moves and the copy does not, so the check below can
  // never keep passing about a scene that no longer exists.
  it('matches scene.ts and shaders.ts', () => {
    const number = (name: string) => Number(new RegExp(`const ${name} = ([0-9.]+);`).exec(scene)?.[1]);
    expect(number('SHEET_WIDTH')).toBe(SHEET_WIDTH);
    expect(number('SHEET_HEIGHT')).toBe(SHEET_HEIGHT);
    expect(number('SEGMENTS_X')).toBe(SEGMENTS_X);
    expect(number('SEGMENTS_Y')).toBe(SEGMENTS_Y);
    expect(number('CAMERA_Z')).toBe(CAMERA_Z);
    expect(shader).toContain(`float k=uBend*${CURL_PER_BEND};`);
    // The scale the replay multiplies by now comes from the layout, as it does in the scene: hold that pairing here.
    expect(layoutFor(DESKTOP_ASPECT).scale).toBe(DESKTOP_SHEET_SCALE);
  });

  it('is fed the layout and the scale the scene actually draws with', () => {
    // The replay proves `layoutFor`, never the scene's use of it. Reverting the scene to the default layout (the first
    // version's defect) or to a literal scale kept every other test green, so the wiring is held here at the call site.
    // Comments are stripped first, because a guard that reads raw source is satisfied by a comment that quotes the
    // right call. It is a tripwire on names: renaming `arrangement` or `aspect` in the scene means updating it here.
    const code = scene.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    const count = (pattern: RegExp) => [...code.matchAll(pattern)].length;
    // one pose call, fed the arrangement's layout and the same aspect the camera uses
    expect(count(/\bsheetPose\(/g)).toBe(1);
    expect(code).toMatch(/sheetPose\(\s*index,\s*focus,\s*aspect,\s*arrangement\.layout\s*\)/);
    expect(code).toMatch(/aspect = canvasSize\.width \/ canvasSize\.height;/);
    expect(count(/^\s*aspect = /gm)).toBe(1);
    // the arrangement is only ever laid out from that aspect: the first sheet and every resize
    expect(count(/\blayoutFor\(/g)).toBe(2);
    expect(count(/\blayoutFor\(aspect\)/g)).toBe(2);
    // one scale site, from the arrangement, and a resize at start-up so the first frame is laid out
    expect(count(/\.setScalar\(/g)).toBe(1);
    expect(code).toMatch(/mesh\.scale\.setScalar\(\s*arrangement\.scale\s*\)/);
    expect(count(/^\s*resize\(\);\s*$/gm)).toBe(2);
    expect(code).not.toContain('DEFAULT_LAYOUT');
  });
});

describe('no sheet passes through another', () => {
  // Two resolutions, because one is not enough to be honest. A swap window is narrow in scroll: at the phone drift this
  // slice found, the crossings below aspect 0.7 are invisible at a 0.05 step of scroll and show at 0.025, so the phone
  // end is sampled at the finer step. The blend is swept at 0.05; the same sweep at 0.0125 was run once and also finds
  // nothing, so the coarser step is not hiding anything there. Naming aspects alone is not enough either — a single
  // aspect can sit between two windows — so the blend is swept rather than sampled.
  const PHONE_ASPECTS = [0.3, 0.4, 0.46, 0.5, 0.6];
  const BLEND = Array.from({ length: 19 }, (_, index) => Number((0.7 + index * 0.05).toFixed(2)));
  const FINE = 0.025;
  // These sweeps replay a software depth buffer over hundreds of poses: 1 to 2.5 seconds on a quiet machine, which is
  // half of vitest's 5 second default, so a loaded machine (a parallel check, CI) tips them over. The cost is the replay
  // itself (about 225 million point-in-triangle tests for the blend sweep); two attempts to make it cheaper (a covered-
  // cell list for the pair comparison, a scanline span per row) did not speed it up, so the three that need the room
  // get it and the quick ones keep the default. Assertions are unchanged.
  const SWEEP_TIMEOUT = 60000;

  const sweep = (aspects: number[], step: number, edit?: (layout: Layout) => Layout) =>
    aspects.flatMap((aspect) => {
      const { layout, scale } = layoutFor(aspect);
      return crossings(edit === undefined ? layout : edit(layout), aspect, scale, step);
    });

  // The floor is aspect 0.25, measured. The edge depends on the scroll step, because a swap window a few thousandths
  // of a focus wide is invisible to a coarser one: the shipped phone layout is clean from 0.248 up at steps down to
  // 0.0015625, but at 0.003125 it still crosses at 0.244 and 0.246, and further down at the coarser steps (four
  // windows at each aspect from about 0.19 to 0.236, more below). 0.25 is a 390 x 1560 window; the narrowest real
  // phone is about 0.4, so what lies below is a tall, narrow desktop window and nothing a handset reaches. More drift
  // moves the band down and does not remove it (2.0 clears 0.2 and still crosses at 0.15; 8 clears 0.15 and still
  // crosses at 0.05). Both sides of the edge are held, so a regression above it and an improvement below it are noticed.
  const PHONE_FLOOR = 0.25;
  const EDGE = 0.003125;
  it.each([1.2, 1.33, 1.6, 2.4])('at an aspect of %s, at every scroll position', (aspect) => {
    const { layout, scale } = layoutFor(aspect);
    expect(crossings(layout, aspect, scale, 0.05)).toEqual([]);
  });

  it('is clean at the floor and just above it, at a scroll step fine enough to see the edge', {
    timeout: 60000,
  }, () => {
    expect(sweep([PHONE_FLOOR, 0.26, 0.3], EDGE)).toEqual([]);
  });

  it('crosses below the floor at the step that can see it, so the floor stays a measured edge', () => {
    // 0.05 is blind here (it finds nothing at 0.2); 0.025 sees four windows. If this starts passing with no crossing,
    // the layout got better: lower PHONE_FLOOR and the design doc's number, do not delete the test.
    const { layout, scale } = layoutFor(0.2);
    expect(crossings(layout, 0.2, scale, FINE).length).toBeGreaterThan(0);
  });

  it('has no crossing on a phone, sampled finely enough to see one', { timeout: SWEEP_TIMEOUT }, () => {
    expect(sweep(PHONE_ASPECTS, FINE)).toEqual([]);
  });

  it('has no crossing anywhere between the phone silhouette and the desktop one', { timeout: SWEEP_TIMEOUT }, () => {
    expect(sweep(BLEND, 0.05)).toEqual([]);
  });

  it('holds the phone drift at the value the phone needs, and can see it when it is not', {
    timeout: SWEEP_TIMEOUT,
  }, () => {
    // The phone silhouette's own drift. At 0.5 the phone end crosses in twenty places at this step and nowhere at the
    // coarser one, which is how the first version of this test passed while the phone still crossed.
    expect(sweep(PHONE_ASPECTS, FINE, (layout) => ({ ...layout, drift: 0.5 })).length).toBeGreaterThan(0);
  });

  it('can see a crossing when there is one (a read sheet that drifts out too slowly)', () => {
    const swapping: Layout = { ...DEFAULT_LAYOUT, drift: 0.5 };
    expect(crossings(swapping, 1.6, layoutFor(1.6).scale, 0.05).length).toBeGreaterThan(0);
  });
});
