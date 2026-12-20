import { describe, expect, it } from 'vitest';
import {
  BODY_D,
  BODY_H,
  BODY_W,
  CABINET,
  cardText,
  DRAWER_IDS,
  FLAG_PITCH,
  fitDistance,
  flagCount,
  flagThreshold,
  flagX,
  frameExtent,
  HOVER_LIFT,
  INTRO_OUT,
  LEAN_PITCH,
  LEAN_REACH,
  LEAN_YAW,
  leanFor,
  MIN_HEIGHT,
  MIN_WIDTH,
  PRESS_DEPTH,
  pullTarget,
  REST_YAW,
  SPRING,
  slotY,
  springSettled,
  stepSpring,
  whyNoCabinet,
} from '~/lib/cabinet';

describe('where the drawers sit', () => {
  it('stacks one drawer per page drawer down the column, evenly, centred, the first at the top', () => {
    expect(DRAWER_IDS).toHaveLength(CABINET.count);
    const ys = DRAWER_IDS.map((_, index) => slotY(index));
    expect(ys[2]).toBeCloseTo(0, 10);
    expect(ys[0]).toBeCloseTo(-(ys[4] ?? 0), 10);
    expect(ys[0]).toBeGreaterThan(ys[1] ?? 0);
    for (let i = 1; i < ys.length; i += 1)
      expect((ys[i - 1] ?? 0) - (ys[i] ?? 0)).toBeCloseTo(CABINET.drawerH + CABINET.gap, 10);
    // The top drawer clears the cabinet's top plate, the bottom one its bottom plate.
    expect((ys[0] ?? 0) + CABINET.drawerH / 2).toBeLessThan(BODY_H / 2);
  });

  it('lays the flags in a centred row that fits the front', () => {
    expect(flagX(0)).toBeCloseTo(-flagX(CABINET.flagMax - 1), 10);
    expect(flagX(1) - flagX(0)).toBeCloseTo(FLAG_PITCH, 10);
    expect(flagX(CABINET.flagMax - 1) + CABINET.flagW / 2).toBeLessThan(CABINET.drawerW / 2);
  });
});

describe('how far a drawer is out', () => {
  const rest = { open: false, hovered: false, pressed: false };

  it('is all the way for an open page drawer, a nudge for a pointed-at shut one, and flush otherwise', () => {
    expect(pullTarget({ ...rest, open: true })).toBe(CABINET.pull);
    expect(pullTarget({ ...rest, open: true, hovered: true })).toBe(CABINET.pull);
    expect(pullTarget({ ...rest, hovered: true })).toBe(HOVER_LIFT);
    expect(pullTarget(rest)).toBe(0);
    expect(HOVER_LIFT).toBeLessThan(CABINET.pull / 4);
  });

  it('is pushed in while pressed, whatever the drawer was doing', () => {
    expect(PRESS_DEPTH).toBeLessThan(0);
    expect(pullTarget({ ...rest, pressed: true })).toBe(PRESS_DEPTH);
    expect(pullTarget({ open: true, hovered: true, pressed: true })).toBe(PRESS_DEPTH);
  });

  it('starts every drawer part out for its slide-in, short of the full pull', () => {
    expect(INTRO_OUT).toBeGreaterThan(0);
    expect(INTRO_OUT).toBeLessThan(1);
  });
});

describe('the spring', () => {
  const run = (target: number, from = { x: 0, v: 0 }, seconds = 3, step = 1 / 60) => {
    const state = { ...from };
    const xs: number[] = [];
    for (let t = 0; t < seconds; t += step) {
      stepSpring(state, target, step);
      xs.push(state.x);
    }
    return { state, xs };
  };

  it('overshoots a little and then settles on the target', () => {
    const { state, xs } = run(1);
    expect(Math.max(...xs)).toBeGreaterThan(1.001);
    // A drawer must not fling: the overshoot is small.
    expect(Math.max(...xs)).toBeLessThan(1.2);
    expect(springSettled(state, 1)).toBe(true);
  });

  it('has the damping ratio the page’s one spring is meant to have', () => {
    const ratio = SPRING.c / (2 * Math.sqrt(SPRING.k));
    expect(ratio).toBeGreaterThan(0.45);
    expect(ratio).toBeLessThan(0.7);
  });

  it('settles inside a second, which is as slow as anything on this page may be', () => {
    const { xs } = run(1);
    const settledAt = xs.findIndex((_, i) => xs.slice(i).every((x) => Math.abs(x - 1) < 0.0015)) / 60;
    expect(settledAt).toBeGreaterThan(0.2);
    expect(settledAt).toBeLessThan(1);
  });

  it('gives the same answer at 30 and at 144 frames a second, within rounding', () => {
    const a = run(1, { x: 0, v: 0 }, 0.5, 1 / 30).state.x;
    const b = run(1, { x: 0, v: 0 }, 0.5, 1 / 144).state.x;
    expect(a).toBeCloseTo(b, 2);
  });

  it('does nothing for a non-positive step, and cannot be flung by a stalled frame', () => {
    const state = { x: 0.2, v: 0.3 };
    stepSpring(state, 1, 0);
    stepSpring(state, 1, -1);
    stepSpring(state, 1, Number.NaN);
    expect(state).toEqual({ x: 0.2, v: 0.3 });
  });

  it('counts a stalled frame as a tenth of a second, so a woken tab does a bounded amount of work', () => {
    const stalled = { x: 0, v: 0 };
    const tenth = { x: 0, v: 0 };
    stepSpring(stalled, 1, 60);
    stepSpring(tenth, 1, 0.1);
    expect(stalled).toEqual(tenth);
    // and that tenth is far short of arriving, which is the point of the cap
    expect(springSettled(stalled, 1)).toBe(false);
  });

  it('is not settled while still moving, even when it is passing through the target', () => {
    expect(springSettled({ x: 1, v: 2 }, 1)).toBe(false);
    expect(springSettled({ x: 1.0005, v: 0.001 }, 1)).toBe(true);
    expect(springSettled({ x: 1.01, v: 0 }, 1)).toBe(false);
  });

  it('knocked by a velocity kick, moves and then comes back', () => {
    const state = { x: 0, v: 1.6 };
    let peak = 0;
    for (let t = 0; t < 3; t += 1 / 60) {
      stepSpring(state, 0, 1 / 60);
      peak = Math.max(peak, Math.abs(state.x));
    }
    expect(peak).toBeGreaterThan(0.02);
    expect(peak).toBeLessThan(0.3);
    expect(springSettled(state, 0)).toBe(true);
  });
});

describe('the flags', () => {
  it('rise in order as a drawer comes out, the first soonest, the last still before it is fully out', () => {
    const thresholds = Array.from({ length: CABINET.flagMax }, (_, j) => flagThreshold(j));
    for (let j = 1; j < thresholds.length; j += 1) expect(thresholds[j]).toBeGreaterThan(thresholds[j - 1] ?? 0);
    expect(thresholds[0]).toBeGreaterThan(0);
    expect(thresholds[CABINET.flagMax - 1]).toBeLessThan(CABINET.pull);
    expect(flagThreshold(99)).toBe(flagThreshold(CABINET.flagMax - 1));
  });

  it('counts what a drawer holds, a whole number the front has room for', () => {
    expect(flagCount('3')).toBe(3);
    expect(flagCount('2.9')).toBe(2);
    expect(flagCount('0')).toBe(0);
    expect(flagCount('99')).toBe(CABINET.flagMax);
    expect(flagCount('-4')).toBe(0);
    expect(flagCount('')).toBe(0);
    expect(flagCount('many')).toBe(0);
    expect(flagCount(undefined)).toBe(0);
    expect(flagCount(null)).toBe(0);
  });
});

describe('leaning toward the pointer', () => {
  it('turns and tips toward it, in proportion, and no further than its limit', () => {
    expect(leanFor(0, 0)).toEqual({ yaw: 0, pitch: 0 });
    expect(leanFor(LEAN_REACH, LEAN_REACH)).toEqual({ yaw: LEAN_YAW, pitch: LEAN_PITCH });
    expect(leanFor(-LEAN_REACH, -LEAN_REACH)).toEqual({ yaw: -LEAN_YAW, pitch: -LEAN_PITCH });
    expect(leanFor(LEAN_REACH / 2, 0).yaw).toBeCloseTo(LEAN_YAW / 2, 10);
    expect(leanFor(10_000, -10_000)).toEqual({ yaw: LEAN_YAW, pitch: -LEAN_PITCH });
  });

  it('leans nothing for a pointer that has never moved', () => {
    expect(leanFor(Number.NaN, Number.NaN)).toEqual({ yaw: 0, pitch: 0 });
    expect(leanFor(Number.POSITIVE_INFINITY, 0).yaw).toBe(0);
  });

  it('stays a lean, not a swing: far smaller than the rest turn', () => {
    expect(LEAN_YAW).toBeLessThan(REST_YAW / 2);
    expect(REST_YAW).toBeGreaterThan(0);
  });
});

describe('framing', () => {
  it('asks for more room when the cabinet is turned, and always for the full height', () => {
    expect(frameExtent(0.5).width).toBeGreaterThan(frameExtent(0).width);
    expect(frameExtent(-0.5).width).toBeCloseTo(frameExtent(0.5).width, 10);
    expect(frameExtent(0).height).toBeGreaterThan(BODY_H);
    expect(frameExtent(0).width).toBeGreaterThan(BODY_W);
    // A pulled drawer sticks out by more than the body is deep, which is why the width grows with the turn.
    expect(BODY_D + CABINET.pull).toBeGreaterThan(BODY_W);
  });

  it('backs the camera off until the tighter of the two dimensions fits, and never divides by nothing', () => {
    const tall = { width: 1, height: 10 };
    const wide = { width: 10, height: 1 };
    const half = Math.tan((24 * Math.PI) / 360);
    expect(fitDistance(0.3, 24, tall)).toBeCloseTo(Math.max(10 / 2 / half, 1 / 2 / (half * 0.3)), 10);
    expect(fitDistance(0.3, 24, wide)).toBeCloseTo(10 / 2 / (half * 0.3), 10);
    expect(fitDistance(0.3, 24, wide)).toBeGreaterThan(fitDistance(3, 24, wide));
    expect(Number.isFinite(fitDistance(0, 24, tall))).toBe(true);
    expect(Number.isFinite(fitDistance(Number.NaN, 24, tall))).toBe(true);
  });
});

describe('when the cabinet is withheld', () => {
  const live = { reduced: false, hasWebGL2: true, width: 1280, height: 800 };

  it('draws it when nothing argues against, down to exactly the smallest window', () => {
    expect(whyNoCabinet(live)).toBeNull();
    expect(whyNoCabinet({ ...live, width: MIN_WIDTH, height: MIN_HEIGHT })).toBeNull();
  });

  it('withholds it, with the reason, for each thing that should', () => {
    expect(whyNoCabinet({ ...live, reduced: true })).toBe('reduced-motion');
    expect(whyNoCabinet({ ...live, hasWebGL2: false })).toBe('no-webgl2');
    expect(whyNoCabinet({ ...live, width: MIN_WIDTH - 1 })).toBe('narrow');
    expect(whyNoCabinet({ ...live, height: MIN_HEIGHT - 1 })).toBe('short');
  });

  it('names the first reason when several apply, so the order is a decision and not an accident', () => {
    expect(whyNoCabinet({ reduced: true, hasWebGL2: false, width: 300, height: 300 })).toBe('reduced-motion');
    expect(whyNoCabinet({ reduced: false, hasWebGL2: false, width: 300, height: 300 })).toBe('no-webgl2');
    expect(whyNoCabinet({ reduced: false, hasWebGL2: true, width: 300, height: 300 })).toBe('narrow');
  });
});

describe('what is written on a card', () => {
  it('is short, one line and never empty', () => {
    expect(cardText('38%')).toBe('38%');
    expect(cardText('  2 /   5 ')).toBe('2 / 5');
    expect(cardText('')).toBe('·');
    expect(cardText(undefined)).toBe('·');
    expect(cardText(null)).toBe('·');
    expect(cardText('a very long summary line')).toBe('a very …');
    expect([...cardText('a very long summary line')].length).toBeLessThanOrEqual(8);
  });

  it('allows a longer name than a number', () => {
    expect(cardText('libraries', 10)).toBe('libraries');
    expect(cardText('a very long name', 10)).toBe('a very lo…');
  });
});
