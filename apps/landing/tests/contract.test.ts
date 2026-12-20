import { describe, expect, it } from 'vitest';
import {
  BOW_PER_PX_S,
  bowGoal,
  CORE_RADIUS,
  EDGE_PX,
  FULL_RADIUS,
  GUTTER_MIN_PX,
  KNOB,
  layoutFor,
  MAX_BOW,
  OVERHANG,
  readProgress,
  rolls,
  SEAL_AT,
  type Spring,
  sealGoal,
  springSettled,
  stepSpring,
  TURN_SLACK,
  Y_BOTTOM,
  Y_TOP,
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

describe('where the scroll sits', () => {
  const desktop = { width: 1440, height: 900, sheetRight: 1196 };
  const unit = (height: number) => height / 2;
  /** The pixel extent of the whole spindle with its knobs, from a layout. */
  const extent = (facts: { width: number; height: number }, layout: ReturnType<typeof layoutFor>) => {
    const u = unit(facts.height);
    const half = (layout.paperWidth * u) / 2 + (OVERHANG + KNOB) * u * TURN_SLACK;
    const centre = layout.centreX * u + facts.width / 2;
    return { left: centre - half, right: centre + half, centre };
  };

  it('stands in the gutter beside the sheet when there is room, and every part of it fits the window', () => {
    const layout = layoutFor(desktop);
    expect(layout.tucked).toBe(false);
    const { left, right, centre } = extent(desktop, layout);
    expect(centre).toBeGreaterThan(desktop.sheetRight);
    expect(left).toBeGreaterThanOrEqual(desktop.sheetRight);
    expect(right).toBeLessThanOrEqual(desktop.width - EDGE_PX + 1e-9);
  });

  it('never lets a knob pass the window edge, at any width from a phone to a wide desktop', () => {
    for (const width of [360, 390, 600, 768, 1024, 1280, 1440, 1920, 2560]) {
      const facts = { width, height: 900, sheetRight: Math.min(width - 4, width * 0.83) };
      expect(extent(facts, layoutFor(facts)).right).toBeLessThanOrEqual(width - EDGE_PX + 1e-9);
    }
  });

  it('tucks behind the sheet on a phone, with its middle inside the sheet so only the ends show', () => {
    const facts = { width: 390, height: 844, sheetRight: 370 };
    const layout = layoutFor(facts);
    expect(layout.tucked).toBe(true);
    expect(extent(facts, layout).centre).toBeLessThan(facts.sheetRight);
  });

  it('tucks as soon as the gutter is narrower than the minimum, and not before', () => {
    expect(layoutFor({ width: 1000, height: 900, sheetRight: 1000 - GUTTER_MIN_PX }).tucked).toBe(false);
    expect(layoutFor({ width: 1000, height: 900, sheetRight: 1000 - GUTTER_MIN_PX + 1 }).tucked).toBe(true);
  });

  it('never makes the paper wider than 260px, however wide the screen', () => {
    const wide = layoutFor({ width: 3000, height: 900, sheetRight: 1700 });
    expect(wide.paperWidth * unit(900)).toBeLessThanOrEqual(260 + 1e-9);
  });

  it('keeps the scroll between the sticky header and the footer: its ends stay inside the middle of the window', () => {
    expect(Y_TOP).toBeLessThanOrEqual(0.65);
    expect(Y_BOTTOM).toBeGreaterThanOrEqual(-0.65);
    expect(Y_TOP + FULL_RADIUS).toBeLessThan(0.85);
    expect(Y_BOTTOM - FULL_RADIUS).toBeGreaterThan(-0.85);
  });
});

describe('the seal', () => {
  it('is pressed on at the end of the page and lifts again when the reader goes back up', () => {
    expect(sealGoal(0)).toBe(0);
    expect(sealGoal(SEAL_AT - 0.001)).toBe(0);
    expect(sealGoal(SEAL_AT)).toBe(1);
    expect(sealGoal(1)).toBe(1);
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

describe('the bow', () => {
  it('follows the scroll speed, down pulls it toward the reader', () => {
    expect(bowGoal(0)).toBe(0);
    expect(bowGoal(1000)).toBeCloseTo(1000 * BOW_PER_PX_S, 12);
    expect(bowGoal(-1000)).toBeCloseTo(-1000 * BOW_PER_PX_S, 12);
  });

  it('is capped, and survives a nonsense speed', () => {
    expect(bowGoal(1e9)).toBe(MAX_BOW);
    expect(bowGoal(-1e9)).toBe(-MAX_BOW);
    expect(bowGoal(Number.NaN)).toBe(0);
  });
});
