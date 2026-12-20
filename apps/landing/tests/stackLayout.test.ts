import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT, type Layout, pixelRatioFor } from '~/lib/stack';
import {
  canvasSizing,
  DESKTOP_ASPECT,
  DESKTOP_SHEET_SCALE,
  HEIGHT_NOISE_PX,
  layoutFor,
  PHONE_ASPECT,
  PHONE_LAYOUT,
  PHONE_PIXEL_BUDGET,
  PHONE_SHEET_SCALE,
  stackPixelRatio,
  viewportChanged,
} from '~/lib/stackLayout';

/**
 * The desktop silhouette written out, field by field, as `layoutFor` must produce it at and above `DESKTOP_ASPECT`.
 * A literal on purpose: the assertion used to compare `layoutFor` with `DEFAULT_LAYOUT`, which is the constant it
 * returns, so it held whatever that constant became. It did — on `main`, `drift` moved from 0.5 to 1.5 with every gate
 * green. Written out, an intended change to a default has to edit this object in the same commit and an accidental one
 * fails here.
 */
/** The scene, read as text: workerd has no canvas, so its one sizing call is checked at the source. */
const scene = readFileSync(fileURLToPath(new URL('../src/three/scene.ts', import.meta.url)), 'utf8');

const DESKTOP_PINNED: Layout = {
  xFocus: 0.78,
  pull: 0.18,
  drift: 1.5,
  lift: 0.3,
  yAhead: 0.06,
  depthAhead: 0.5,
  depthPast: 0.65,
  restTilt: 0.12,
  spin: 0.35,
  settleTilt: 0.05,
  yaw: 0.18,
  bend: 0.9,
  maxDistance: 6,
};

/**
 * The phone silhouette written out, all 13 fields. Most of the phone's values are the desktop defaults, so comparing
 * `layoutFor` with `PHONE_LAYOUT` — the constant it returns — left those fields unpinned exactly like the desktop one.
 */
const PHONE_PINNED: Layout = {
  xFocus: 1.2,
  pull: 0.1,
  drift: 1.5,
  lift: 0.3,
  yAhead: 0.06,
  depthAhead: 0.5,
  depthPast: 0.65,
  restTilt: 0.28,
  spin: 0.35,
  settleTilt: 0.05,
  yaw: 0.1,
  bend: 0.9,
  maxDistance: 6,
};

const FIELDS: readonly (keyof Layout)[] = [
  'xFocus',
  'pull',
  'drift',
  'lift',
  'yAhead',
  'depthAhead',
  'depthPast',
  'restTilt',
  'spin',
  'settleTilt',
  'yaw',
  'bend',
  'maxDistance',
];

function sample(from: number, to: number, step: number): number[] {
  const out: number[] = [];
  for (let value = from; value <= to + 1e-9; value += step) out.push(value);
  return out;
}

describe('layoutFor', () => {
  it('is the desktop layout and scale from the desktop aspect up, so desktop is held', () => {
    // Pinned to `DESKTOP_PINNED`, not to `DEFAULT_LAYOUT`: see the object's comment.
    for (const aspect of [DESKTOP_ASPECT, 1.5, 1.78, 2.4, 5, Number.POSITIVE_INFINITY]) {
      const { layout, scale } = layoutFor(aspect);
      expect(layout).toEqual(DESKTOP_PINNED);
      expect(scale).toBe(1.05);
      expect(scale).toBe(DESKTOP_SHEET_SCALE);
    }
  });

  it('pins the default that shipped a silent change, so it cannot do it twice', () => {
    // `drift` went from 0.5 to 1.5 on `main` and the whole suite stayed green, because the desktop test compared
    // `DEFAULT_LAYOUT` with itself. This field keeps its own guard as well as its line in `DESKTOP_PINNED`.
    expect(DEFAULT_LAYOUT.drift).toBe(1.5);
  });

  it('is the phone layout at and below the phone aspect', () => {
    // Pinned to `PHONE_PINNED`, not to `PHONE_LAYOUT`: see the object's comment.
    for (const aspect of [PHONE_ASPECT, 0.46, 0.3, 0]) {
      const { layout, scale } = layoutFor(aspect);
      expect(layout).toEqual(PHONE_PINNED);
      expect(scale).toBe(PHONE_SHEET_SCALE);
    }
  });

  it('makes the phone sheets smaller and pushes them farther out than the desktop ones', () => {
    expect(PHONE_SHEET_SCALE).toBeLessThan(DESKTOP_SHEET_SCALE);
    expect(PHONE_LAYOUT.xFocus).toBeGreaterThan(DEFAULT_LAYOUT.xFocus);
    expect(PHONE_LAYOUT.restTilt).toBeGreaterThan(DEFAULT_LAYOUT.restTilt);
  });

  it('never jumps: every field and the scale move by a small bound per 0.01 of aspect, from 0.3 to 2.5', () => {
    const aspects = sample(0.3, 2.5, 0.01);
    for (let index = 1; index < aspects.length; index += 1) {
      const before = layoutFor(aspects[index - 1] ?? 0);
      const after = layoutFor(aspects[index] ?? 0);
      expect(Math.abs(after.scale - before.scale)).toBeLessThan(0.01);
      for (const field of FIELDS) {
        const span = Math.abs(PHONE_LAYOUT[field] - DEFAULT_LAYOUT[field]);
        expect(Math.abs(after.layout[field] - before.layout[field])).toBeLessThanOrEqual(span * 0.025 + 1e-12);
      }
    }
  });

  it('stays between the phone and the desktop values at every aspect', () => {
    for (const aspect of sample(0.3, 2.5, 0.05)) {
      const { layout, scale } = layoutFor(aspect);
      expect(scale).toBeGreaterThanOrEqual(PHONE_SHEET_SCALE);
      expect(scale).toBeLessThanOrEqual(DESKTOP_SHEET_SCALE);
      for (const field of FIELDS) {
        const low = Math.min(PHONE_LAYOUT[field], DEFAULT_LAYOUT[field]);
        const high = Math.max(PHONE_LAYOUT[field], DEFAULT_LAYOUT[field]);
        expect(layout[field]).toBeGreaterThanOrEqual(low - 1e-12);
        expect(layout[field]).toBeLessThanOrEqual(high + 1e-12);
      }
    }
  });

  it('gives a finite layout and a positive scale for garbage', () => {
    for (const aspect of [0, -1, -Infinity, Number.NaN, Infinity, 1e308, -1e308]) {
      const { layout, scale } = layoutFor(aspect);
      expect(Number.isFinite(scale) && scale > 0).toBe(true);
      for (const field of FIELDS) expect(Number.isFinite(layout[field])).toBe(true);
    }
  });
});

describe('viewportChanged', () => {
  const laid = { width: 390, height: 844 };

  it('ignores a height-only change smaller than the URL bar noise, either way', () => {
    expect(viewportChanged(laid, { width: 390, height: 844 })).toBe(false);
    expect(viewportChanged(laid, { width: 390, height: 844 + 80 })).toBe(false);
    expect(viewportChanged(laid, { width: 390, height: 844 - (HEIGHT_NOISE_PX - 1) })).toBe(false);
  });

  it('acts on a height change of the noise size or more (a keyboard, a rotation)', () => {
    expect(viewportChanged(laid, { width: 390, height: 844 - HEIGHT_NOISE_PX })).toBe(true);
    expect(viewportChanged(laid, { width: 390, height: 844 + 300 })).toBe(true);
  });

  it('acts on any width change, however small', () => {
    expect(viewportChanged(laid, { width: 391, height: 844 })).toBe(true);
    expect(viewportChanged(laid, { width: 844, height: 390 })).toBe(true);
  });

  it('compares with the size last laid out, so small steps cannot add up unseen', () => {
    let step = laid.height;
    let acted = false;
    for (let index = 0; index < 4; index += 1) {
      step += 40;
      if (viewportChanged(laid, { width: 390, height: step })) acted = true;
    }
    expect(acted).toBe(true);
  });
});

describe('canvasSizing', () => {
  it('sizes the drawing buffer from the host box as it is now, and never lets three.js write the CSS box', () => {
    // A host that loses 80 px (a resized window, the on-screen keyboard): below the noise, so the scene does not lay out
    // again and nothing it would have written gets refreshed. A CSS box three.js wrote would stay at 844; the canvas
    // fills the host, so it is 764. The URL bar alone does not do this: the host is `h-lvh`, the large viewport, which
    // does not change when the bar slides.
    const laidOut = { width: 390, height: 844 };
    const host = { width: 390, height: 764 };
    expect(viewportChanged(laidOut, host)).toBe(false);
    expect(canvasSizing(host)).toEqual({ width: 390, height: 764, updateStyle: false });
  });

  it('never asks for a zero-sized drawing buffer', () => {
    expect(canvasSizing({ width: 0, height: 0 })).toEqual({ width: 1, height: 1, updateStyle: false });
  });

  it('is the only way the scene sizes the canvas, flag included', () => {
    // The helper is worth nothing if its one caller passes a literal: three.js would own the CSS box again and the
    // stale-box bug would come back with every test above still green. Read the call site, since workerd has no canvas.
    const calls = scene.match(/renderer\.setSize\([^)]*\)/g) ?? [];
    expect(calls).toEqual(['renderer.setSize(canvasSize.width, canvasSize.height, canvasSize.updateStyle)']);
    // And nothing else may write the box: a direct style write would bypass the helper just as quietly.
    expect(scene).not.toMatch(/\.style\.(width|height)/);
    expect(scene).not.toMatch(/canvas\.width\s*=/);
    expect(scene).not.toMatch(/canvas\.height\s*=/);
  });
});

describe('stackPixelRatio', () => {
  it('holds a 3x phone to the phone budget, below what pixelRatioFor gives', () => {
    expect(pixelRatioFor(3, 390)).toBe(1.5);
    expect(stackPixelRatio(3, 390, 844)).toBe(PHONE_PIXEL_BUDGET);
    expect(stackPixelRatio(2.625, 412, 915)).toBe(PHONE_PIXEL_BUDGET);
  });

  it('never raises the ratio: a 1x phone stays at 1', () => {
    expect(stackPixelRatio(1, 390, 844)).toBe(1);
    expect(stackPixelRatio(1.1, 390, 844)).toBe(1.1);
  });

  it('holds a phone turned on its side to the same budget', () => {
    expect(stackPixelRatio(3, 844, 390)).toBe(PHONE_PIXEL_BUDGET);
  });

  it('leaves tablets and desktops to pixelRatioFor', () => {
    expect(stackPixelRatio(2, 768, 1024)).toBe(pixelRatioFor(2, 768));
    expect(stackPixelRatio(2, 1024, 768)).toBe(pixelRatioFor(2, 1024));
    expect(stackPixelRatio(2, 1280, 800)).toBe(pixelRatioFor(2, 1280));
    expect(stackPixelRatio(3, 1920, 1080)).toBe(pixelRatioFor(3, 1920));
  });

  it('is finite for garbage', () => {
    expect(stackPixelRatio(Number.NaN, 390, 844)).toBe(1);
    expect(stackPixelRatio(Number.POSITIVE_INFINITY, 390, 844)).toBe(1);
  });
});
