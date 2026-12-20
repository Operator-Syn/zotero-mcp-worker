import { describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT, type Layout, pixelRatioFor } from '~/lib/stack';
import {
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
    for (const aspect of [DESKTOP_ASPECT, 1.5, 1.78, 2.4, 5, Number.POSITIVE_INFINITY]) {
      const { layout, scale } = layoutFor(aspect);
      expect(layout).toEqual(DEFAULT_LAYOUT);
      expect(scale).toBe(1.05);
      expect(scale).toBe(DESKTOP_SHEET_SCALE);
    }
  });

  it('is the phone layout at and below the phone aspect', () => {
    for (const aspect of [PHONE_ASPECT, 0.46, 0.3, 0]) {
      const { layout, scale } = layoutFor(aspect);
      expect(layout).toEqual(PHONE_LAYOUT);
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
