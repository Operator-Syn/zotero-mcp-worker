import { describe, expect, it } from 'vitest';
import {
  beatPosition,
  DEFAULT_LAYOUT,
  damp,
  type Environment,
  focusFor,
  POSE_KEYS,
  pixelRatioFor,
  SHEET_COUNT,
  settled,
  sheetPose,
  whyNot3d,
} from '~/lib/stack';

describe('beatPosition', () => {
  const centers = [100, 400, 1000, 1600];

  it('is the index when the pivot sits on a centre', () => {
    centers.forEach((center, index) => {
      expect(beatPosition(centers, center)).toBe(index);
    });
  });

  it('interpolates linearly between two centres', () => {
    expect(beatPosition(centers, 250)).toBeCloseTo(0.5, 10);
    expect(beatPosition(centers, 700)).toBeCloseTo(1.5, 10);
  });

  it('holds at the ends instead of extrapolating', () => {
    expect(beatPosition(centers, -5000)).toBe(0);
    expect(beatPosition(centers, 99999)).toBe(centers.length - 1);
  });

  it('is zero for no beats and for one beat', () => {
    expect(beatPosition([], 300)).toBe(0);
    expect(beatPosition([500], 300)).toBe(0);
    expect(beatPosition([500], 900)).toBe(0);
  });

  it('never returns NaN for equal or out-of-order centres', () => {
    for (const bad of [
      [200, 200, 300],
      [300, 200, 100],
      [0, 0, 0],
    ]) {
      for (const pivot of [-1, 0, 150, 200, 250, 300, 999]) {
        const beat = beatPosition(bad, pivot);
        expect(Number.isFinite(beat), `${JSON.stringify(bad)} @ ${pivot}`).toBe(true);
        expect(beat).toBeGreaterThanOrEqual(0);
        expect(beat).toBeLessThanOrEqual(bad.length - 1);
      }
    }
  });

  it('treats a non-finite pivot as the start', () => {
    expect(beatPosition(centers, Number.NaN)).toBe(0);
    expect(beatPosition(centers, Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('focusFor', () => {
  it('maps the first beat to the first sheet and the last beat to the last', () => {
    expect(focusFor(0, 9, SHEET_COUNT)).toBe(0);
    expect(focusFor(8, 9, SHEET_COUNT)).toBe(SHEET_COUNT - 1);
  });

  it('is linear between', () => {
    expect(focusFor(4, 9, 5)).toBe(2);
    expect(focusFor(2, 5, 5)).toBe(2);
  });

  it('is zero when there is nothing to spread across', () => {
    expect(focusFor(0, 1, SHEET_COUNT)).toBe(0);
    expect(focusFor(3, 0, SHEET_COUNT)).toBe(0);
    expect(focusFor(2, 9, 1)).toBe(0);
  });

  it('is clamped to the sheets that exist', () => {
    expect(focusFor(-3, 9, SHEET_COUNT)).toBe(0);
    expect(focusFor(99, 9, SHEET_COUNT)).toBe(SHEET_COUNT - 1);
  });
});

describe('sheetPose', () => {
  const FOCUS_GRID = Array.from({ length: 61 }, (_, i) => -2 + i * 0.1);

  it('puts the focused sheet closest to the camera, for whole and fractional focus', () => {
    for (const focus of [0, 1, 2, 3, 4, 5, 0.4, 1.6, 2.5, 4.9]) {
      const nearest = Math.round(focus);
      const zs = Array.from({ length: SHEET_COUNT }, (_, index) => sheetPose(index, focus, 1.6).z);
      const best = zs.indexOf(Math.max(...zs));
      expect(best, `focus ${focus}`).toBe(nearest);
    }
  });

  it('recedes strictly with distance from focus, on either side of it', () => {
    for (const side of [-1, 1]) {
      let previous = Number.POSITIVE_INFINITY;
      for (let distance = 0; distance <= 3; distance += 0.5) {
        const z = sheetPose(3, 3 + side * distance, 1.6).z;
        expect(z).toBeLessThan(previous + 1e-12);
        if (distance > 0) expect(z).toBeLessThan(previous);
        previous = z;
      }
    }
  });

  it('keeps each sheet on its own side of the page, whatever the scroll position', () => {
    for (const focus of FOCUS_GRID) {
      for (let index = 0; index < SHEET_COUNT; index += 1) {
        const { x } = sheetPose(index, focus, 1.6);
        expect(Math.sign(x), `sheet ${index} @ ${focus}`).toBe(index % 2 === 0 ? -1 : 1);
      }
    }
  });

  it('scales sideways with the viewport aspect and changes nothing else', () => {
    for (const focus of [0, 1.3, 2.5, 4.9]) {
      const narrow = sheetPose(2, focus, 1);
      const wide = sheetPose(2, focus, 2);
      expect(wide.x).toBeCloseTo(narrow.x * 2, 10);
      for (const key of POSE_KEYS) {
        if (key !== 'x') expect(wide[key], key).toBeCloseTo(narrow[key], 10);
      }
    }
  });

  it('moves continuously: a tiny change of focus is a tiny change of pose', () => {
    const epsilon = 1e-3;
    const slope = 40;
    for (let index = 0; index < SHEET_COUNT; index += 1) {
      for (const focus of FOCUS_GRID) {
        const a = sheetPose(index, focus, 1.6);
        const b = sheetPose(index, focus + epsilon, 1.6);
        for (const key of POSE_KEYS) {
          expect(Math.abs(b[key] - a[key]), `${key} sheet ${index} @ ${focus}`).toBeLessThan(slope * epsilon);
        }
      }
    }
  });

  it('stays finite and bounded however far the focus runs', () => {
    for (const focus of [-1e6, -100, -7, 0, 7, 100, 1e6]) {
      for (let index = 0; index < SHEET_COUNT; index += 1) {
        for (const key of POSE_KEYS) {
          const value = sheetPose(index, focus, 1.6)[key];
          expect(Number.isFinite(value), `${key} @ ${focus}`).toBe(true);
          expect(Math.abs(value), `${key} @ ${focus}`).toBeLessThan(20);
        }
      }
    }
  });

  it('treats a non-finite focus or aspect as a resting stack rather than NaN', () => {
    for (const key of POSE_KEYS) {
      expect(Number.isFinite(sheetPose(1, Number.NaN, 1.6)[key])).toBe(true);
      expect(Number.isFinite(sheetPose(1, 2, Number.NaN)[key])).toBe(true);
    }
    expect(sheetPose(1, Number.NaN, 1.6)).toEqual(sheetPose(1, 0, 1.6));
  });

  it('bends a sheet only while it is moving past, and in opposite directions leaving and arriving', () => {
    expect(sheetPose(2, 2, 1.6).bend).toBeCloseTo(0, 10);
    expect(sheetPose(2, 4, 1.6).bend).toBeCloseTo(0, 10);
    const leaving = sheetPose(2, 2.5, 1.6).bend;
    const arriving = sheetPose(2, 1.5, 1.6).bend;
    expect(Math.abs(leaving)).toBeGreaterThan(0.01);
    expect(Math.abs(arriving)).toBeGreaterThan(0.01);
    expect(Math.sign(leaving)).toBe(-Math.sign(arriving));
  });

  it('lets a sheet that has been read fly off further than one that is still to come', () => {
    const read = sheetPose(2, 4, 1.6);
    const ahead = sheetPose(2, 0, 1.6);
    expect(Math.abs(read.x)).toBeGreaterThan(Math.abs(ahead.x));
    expect(Math.abs(read.rotZ)).toBeGreaterThan(Math.abs(ahead.rotZ));
  });

  it('uses the layout it is given', () => {
    const tight = { ...DEFAULT_LAYOUT, depthAhead: DEFAULT_LAYOUT.depthAhead * 3 };
    expect(sheetPose(3, 0, 1.6, tight).z).toBeLessThan(sheetPose(3, 0, 1.6).z);
  });
});

describe('damp', () => {
  it('stays put with no time passing', () => {
    expect(damp(3, 10, 6, 0)).toBe(3);
  });

  it('arrives at the target given long enough', () => {
    expect(damp(3, 10, 6, 100)).toBeCloseTo(10, 10);
  });

  it('does not depend on how the time is sliced', () => {
    const whole = damp(0, 1, 5, 0.2);
    const halves = damp(damp(0, 1, 5, 0.1), 1, 5, 0.1);
    expect(halves).toBeCloseTo(whole, 10);
  });

  it('never overshoots, for any step', () => {
    for (const dt of [0.001, 0.016, 0.1, 1, 50]) {
      const value = damp(0, 1, 8, dt);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  it('ignores a negative or non-finite step rather than running backwards', () => {
    expect(damp(2, 9, 6, -1)).toBe(2);
    expect(damp(2, 9, 6, Number.NaN)).toBe(2);
  });
});

describe('settled', () => {
  it('is true for identical poses and false when any one field is off by more than the tolerance', () => {
    const base = sheetPose(1, 1, 1.6);
    expect(settled(base, { ...base }, 1e-3)).toBe(true);
    for (const key of POSE_KEYS) {
      expect(settled(base, { ...base, [key]: base[key] + 0.01 }, 1e-3), key).toBe(false);
      expect(settled(base, { ...base, [key]: base[key] + 0.0001 }, 1e-3), key).toBe(true);
    }
  });
});

describe('whyNot3d', () => {
  const capable: Environment = {
    motionReduced: false,
    hasWebGL2: true,
    saveData: false,
    deviceMemoryGb: 8,
    cpuThreads: 8,
  };

  it('runs on a capable desktop', () => {
    expect(whyNot3d(capable)).toBeNull();
  });

  it('runs when the browser does not report memory or cores', () => {
    expect(whyNot3d({ ...capable, deviceMemoryGb: null, cpuThreads: null })).toBeNull();
  });

  it('stays out of the way when motion is reduced, whatever else is true', () => {
    expect(whyNot3d({ ...capable, motionReduced: true })).toBe('motion-reduced');
  });

  it('needs WebGL2', () => {
    expect(whyNot3d({ ...capable, hasWebGL2: false })).toBe('no-webgl2');
  });

  it('does not turn a phone away for being a phone: only its motion, WebGL2, data-saver and hardware decide', () => {
    // An iPhone-class profile: no deviceMemory (Safari does not expose it), six threads, no data-saver request.
    expect(whyNot3d({ ...capable, deviceMemoryGb: null, cpuThreads: 6 })).toBeNull();
    expect(Object.keys(capable)).not.toContain('viewportWidth');
  });

  it('respects a request to save data, and weak hardware', () => {
    expect(whyNot3d({ ...capable, saveData: true })).toBe('save-data');
    expect(whyNot3d({ ...capable, deviceMemoryGb: 2 })).toBe('low-memory');
    expect(whyNot3d({ ...capable, deviceMemoryGb: 4 })).toBeNull();
    expect(whyNot3d({ ...capable, cpuThreads: 2 })).toBe('few-cores');
    expect(whyNot3d({ ...capable, cpuThreads: 4 })).toBeNull();
  });

  it('reports the first reason when there are several, motion first', () => {
    expect(whyNot3d({ ...capable, motionReduced: true, hasWebGL2: false })).toBe('motion-reduced');
    expect(whyNot3d({ ...capable, hasWebGL2: false })).toBe('no-webgl2');
  });
});

describe('pixelRatioFor', () => {
  it('holds a three-times phone screen to the budget instead of drawing nine pixels per CSS pixel', () => {
    expect(pixelRatioFor(3, 390)).toBe(1.5);
    expect(pixelRatioFor(2, 360)).toBe(1.5);
  });

  it('never goes below 1 or above the budget', () => {
    expect(pixelRatioFor(0.5, 1440)).toBe(1);
    expect(pixelRatioFor(1, 1440)).toBe(1);
    expect(pixelRatioFor(3, 1440)).toBe(1.5);
    expect(pixelRatioFor(3, 2560)).toBe(1.25);
  });

  it('survives garbage', () => {
    expect(pixelRatioFor(Number.NaN, 1440)).toBe(1);
    expect(pixelRatioFor(2, Number.NaN)).toBe(1.5);
  });
});
