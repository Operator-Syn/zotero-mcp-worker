import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CLEARANCE_PX,
  CORE_RADIUS,
  FINIAL_PROFILE,
  FULL_RADIUS,
  MIN_WIDTH_PX,
  readProgress,
  rolls,
  SEAL_AT,
  SEAL_HOLDS_TO,
  type Spring,
  sealGoal,
  springSettled,
  stepSpring,
  tipped,
  toWorld,
} from '~/lib/contract';

describe('how far through the page the reader is', () => {
  it('is the scroll position over the room there is to scroll', () => {
    expect(readProgress(0, 3000, 1000)).toBe(0);
    expect(readProgress(1000, 3000, 1000)).toBe(0.5);
    expect(readProgress(2000, 3000, 1000)).toBe(1);
  });

  it('holds at the ends when the browser overscrolls, and at 0 on a page that does not scroll', () => {
    expect(readProgress(-80, 3000, 1000)).toBe(0);
    expect(readProgress(2400, 3000, 1000)).toBe(1);
    expect(readProgress(0, 800, 1000)).toBe(0);
    expect(readProgress(Number.NaN, 3000, 1000)).toBe(0);
  });
});

describe('the two rolls', () => {
  it('starts with the bottom roll bare and the top roll full, and ends with them swapped', () => {
    const start = rolls(0);
    const end = rolls(1);
    expect(start.bottom).toBeCloseTo(CORE_RADIUS, 10);
    expect(start.top).toBeCloseTo(FULL_RADIUS, 10);
    expect(end.top).toBeCloseTo(CORE_RADIUS, 10);
    expect(end.bottom).toBeCloseTo(FULL_RADIUS, 10);
  });

  it('winds the same amount of paper at every point: the two areas always add up to the same', () => {
    const area = (progress: number) => {
      const { top, bottom } = rolls(progress);
      return top * top + bottom * bottom;
    };
    for (const progress of [0, 0.13, 0.5, 0.77, 1]) expect(area(progress)).toBeCloseTo(area(0), 10);
  });

  it('thins the top roll and fattens the bottom one as the reader goes on, never the other way', () => {
    let previous = rolls(0);
    for (let step = 1; step <= 20; step += 1) {
      const now = rolls(step / 20);
      expect(now.top).toBeLessThan(previous.top);
      expect(now.bottom).toBeGreaterThan(previous.bottom);
      previous = now;
    }
  });

  it('clamps a progress outside 0 to 1 instead of inventing a roll', () => {
    expect(rolls(-3)).toEqual(rolls(0));
    expect(rolls(7)).toEqual(rolls(1));
  });
});

describe('where the paper is in the scene', () => {
  const view = { width: 1440, height: 900 };

  it('maps the middle of the viewport to the origin, and the top and bottom of the window to plus and minus one', () => {
    const frame = toWorld({ left: 570, top: 0, width: 300, height: 900 }, view);
    expect(frame).not.toBeNull();
    expect(frame?.centreX).toBeCloseTo(0, 9);
    expect(frame?.topY).toBeCloseTo(1, 9);
    expect(frame?.bottomY).toBeCloseTo(-1, 9);
  });

  it('puts a paper on the left of the window at a negative x, and one lower down at a lower y', () => {
    const frame = toWorld({ left: 100, top: 300, width: 240, height: 400 }, view);
    expect(frame?.centreX).toBeLessThan(0);
    expect(frame?.topY).toBeCloseTo(((900 / 2 - 300) * 2) / 900, 9);
    expect(frame?.bottomY).toBeCloseTo(((900 / 2 - 700) * 2) / 900, 9);
  });

  it('measures a pixel the same way at every size: the paper keeps its pixel size in world units', () => {
    const small = toWorld({ left: 0, top: 0, width: 240, height: 400 }, { width: 1000, height: 600 });
    const tall = toWorld({ left: 0, top: 0, width: 240, height: 400 }, { width: 1000, height: 1200 });
    expect((small?.perPx ?? 0) * 240).toBeCloseTo(0.8, 9);
    expect((tall?.perPx ?? 0) * 240).toBeCloseTo(0.4, 9);
  });

  it('draws nothing when there is no room: hidden, too narrow, or a window with no height', () => {
    expect(toWorld({ left: 0, top: 0, width: 0, height: 0 }, view)).toBeNull();
    expect(toWorld({ left: 0, top: 0, width: MIN_WIDTH_PX - 1, height: 400 }, view)).toBeNull();
    expect(toWorld({ left: 0, top: 0, width: 240, height: 400 }, { width: 1000, height: 0 })).toBeNull();
    expect(toWorld({ left: 0, top: 0, width: Number.NaN, height: 400 }, view)).toBeNull();
  });

  it('keeps the fattest roller clear of the links: the paper stops short of each centre line by more than its radius', () => {
    expect(CLEARANCE_PX).toBeGreaterThan(FULL_RADIUS);
    expect(rolls(0).top).toBeCloseTo(FULL_RADIUS, 9);
    expect(rolls(1).bottom).toBeCloseTo(FULL_RADIUS, 9);
  });
});

describe('the seal', () => {
  it('is pressed on at the end of the page and lifts again when the reader goes back up', () => {
    expect(sealGoal(0)).toBe(0);
    expect(sealGoal(SEAL_AT - 0.001)).toBe(0);
    expect(sealGoal(SEAL_AT)).toBe(1);
    expect(sealGoal(1)).toBe(1);
  });

  it('holds once tied: the reader cannot flicker it by moving a little at the foot of the page', () => {
    expect(tipped(false, SEAL_AT - 0.01)).toBe(false);
    expect(tipped(false, SEAL_AT)).toBe(true);
    expect(tipped(true, SEAL_AT - 0.01)).toBe(true);
    expect(tipped(true, SEAL_HOLDS_TO + 0.01)).toBe(true);
    expect(tipped(true, SEAL_HOLDS_TO)).toBe(false);
    expect(tipped(false, SEAL_HOLDS_TO - 0.1)).toBe(false);
  });

  it('leaves a real gap between tying and untying, and never ties below where it unties', () => {
    expect(SEAL_HOLDS_TO).toBeLessThan(SEAL_AT - 0.1);
    expect(SEAL_HOLDS_TO).toBeGreaterThan(0);
  });

  it('cannot be tipped shut and open again by scrolling a hair either side of the threshold', () => {
    let tied = false;
    let changes = 0;
    for (const p of [0.9, 0.96, SEAL_AT, SEAL_AT - 0.005, SEAL_AT + 0.004, SEAL_AT - 0.002, SEAL_AT + 0.001]) {
      const next = tipped(tied, p);
      if (next !== tied) changes += 1;
      tied = next;
    }
    expect(changes).toBe(1);
  });
});

describe('the spring', () => {
  const run = (goal: number, stiffness: number, damping: number, seconds: number) => {
    let state: Spring = { x: 0, v: 0 };
    let peak = 0;
    for (let frame = 0; frame < seconds * 60; frame += 1) {
      state = stepSpring(state, goal, stiffness, damping, 1 / 60);
      peak = Math.max(peak, state.x);
    }
    return { state, peak };
  };

  it('lands on its goal and stops', () => {
    const { state } = run(1, 260, 16, 3);
    expect(springSettled(state, 1, 1e-3)).toBe(true);
  });

  it('overshoots when under-damped, so the seal lands with a thump', () => {
    expect(run(1, 260, 16, 3).peak).toBeGreaterThan(1.05);
  });

  it('does not overshoot when over-damped', () => {
    expect(run(1, 100, 40, 3).peak).toBeLessThanOrEqual(1 + 1e-6);
  });

  it('is not settled while it is still moving, even if it is passing through its goal', () => {
    expect(springSettled({ x: 1, v: 3 }, 1, 1e-3)).toBe(false);
  });

  it('stays stable at the longest frame the scene allows (0.05s)', () => {
    let state: Spring = { x: 0, v: 0 };
    for (let frame = 0; frame < 400; frame += 1) state = stepSpring(state, 1, 260, 16, 0.05);
    expect(Math.abs(state.x - 1)).toBeLessThan(1e-2);
  });
});

describe('the finial', () => {
  const source = readFileSync(fileURLToPath(new URL('../assets/sculta/finial.sculta', import.meta.url)), 'utf8');

  /** The points on the `revolve([...])` line of the Sculta source, as (radius, along) pairs. */
  const sourcePoints = (): number[][] => {
    const line = source.split('\n').find((text) => text.startsWith('finial = revolve('));
    if (line === undefined) throw new Error('no `finial = revolve(` line in finial.sculta');
    return [...line.matchAll(/\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/g)].map((match) => [
      Number(match[1]),
      Number(match[2]),
    ]);
  };

  it('has the same profile in the Sculta source as in the code that turns it', () => {
    expect(sourcePoints()).toEqual(FINIAL_PROFILE.map(([radius, along]) => [radius, along]));
  });

  it('is a turning: radii are never negative and it advances along the spindle from base to point', () => {
    for (const [radius] of FINIAL_PROFILE) expect(radius).toBeGreaterThanOrEqual(0);
    const alongs = FINIAL_PROFILE.map(([, along]) => along);
    expect([...alongs].sort((a, b) => a - b)).toEqual(alongs);
    expect(FINIAL_PROFILE.at(-1)?.[0]).toBe(0);
  });
});
