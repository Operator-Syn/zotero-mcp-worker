import { describe, expect, it } from 'vitest';
import {
  approach,
  BODY_W,
  CABINET,
  cardText,
  DRAWER_IDS,
  DRAWER_TAU,
  fitDistance,
  HOVER_LIFT,
  MIN_WIDTH,
  pullTarget,
  settled,
  slotX,
  whyNoCabinet,
} from '~/lib/cabinet';

describe('where the drawers sit', () => {
  it('places one drawer per page drawer, evenly, centred on the cabinet', () => {
    expect(DRAWER_IDS).toHaveLength(CABINET.count);
    const xs = DRAWER_IDS.map((_, index) => slotX(index));
    expect(xs[2]).toBeCloseTo(0, 10);
    expect(xs[0]).toBeCloseTo(-(xs[4] ?? 0), 10);
    for (let i = 1; i < xs.length; i += 1)
      expect((xs[i] ?? 0) - (xs[i - 1] ?? 0)).toBeCloseTo(CABINET.drawerW + CABINET.gap, 10);
    // The outermost drawer clears the cabinet's end wall.
    expect((xs[4] ?? 0) + CABINET.drawerW / 2).toBeLessThan(BODY_W / 2);
  });
});

describe('how far a drawer is out', () => {
  it('is all the way for an open page drawer, a nudge for a pointed-at shut one, and flush otherwise', () => {
    expect(pullTarget(true, false)).toBe(CABINET.pull);
    expect(pullTarget(true, true)).toBe(CABINET.pull);
    expect(pullTarget(false, true)).toBe(HOVER_LIFT);
    expect(pullTarget(false, false)).toBe(0);
    expect(HOVER_LIFT).toBeLessThan(CABINET.pull / 4);
  });

  it('approaches without overshooting, whatever the frame rate', () => {
    let a = 0;
    for (let i = 0; i < 6; i += 1) a = approach(a, 1, 1 / 60, DRAWER_TAU);
    let b = 0;
    for (let i = 0; i < 3; i += 1) b = approach(b, 1, 1 / 30, DRAWER_TAU);
    expect(a).toBeLessThan(1);
    expect(a).toBeCloseTo(b, 10);
    expect(approach(1, 0, 10, DRAWER_TAU)).toBeLessThan(0.0001);
    expect(approach(0.3, 1, 0, DRAWER_TAU)).toBe(1);
    expect(approach(0.3, 1, -1, DRAWER_TAU)).toBe(1);
  });

  it('settles inside the page’s own motion scale', () => {
    // From fully out to rest, at 60 frames a second, within the 560 ms the page allows anything.
    let value: number = CABINET.pull;
    let frames = 0;
    while (!settled(value, 0) && frames < 600) {
      value = approach(value, 0, 1 / 60, DRAWER_TAU);
      frames += 1;
    }
    expect(frames / 60).toBeLessThan(0.56);
    expect(frames).toBeGreaterThan(6);
  });
});

describe('framing', () => {
  it('backs the camera off until the span fills the width, and never divides by nothing', () => {
    expect(fitDistance(4, 24, 6)).toBeCloseTo(6 / 2 / (Math.tan((24 * Math.PI) / 360) * 4), 10);
    expect(fitDistance(8, 24, 6)).toBeLessThan(fitDistance(4, 24, 6));
    expect(Number.isFinite(fitDistance(0, 24, 6))).toBe(true);
    expect(Number.isFinite(fitDistance(Number.NaN, 24, 6))).toBe(true);
  });
});

describe('when the cabinet is withheld', () => {
  const live = { reduced: false, hasWebGL2: true, width: 1280 };

  it('draws it when nothing argues against', () => {
    expect(whyNoCabinet(live)).toBeNull();
    expect(whyNoCabinet({ ...live, width: MIN_WIDTH })).toBeNull();
  });

  it('withholds it, with the reason, for each thing that should', () => {
    expect(whyNoCabinet({ ...live, reduced: true })).toBe('reduced-motion');
    expect(whyNoCabinet({ ...live, hasWebGL2: false })).toBe('no-webgl2');
    expect(whyNoCabinet({ ...live, width: MIN_WIDTH - 1 })).toBe('narrow');
  });

  it('names the first reason when several apply, so the order is a decision and not an accident', () => {
    expect(whyNoCabinet({ reduced: true, hasWebGL2: false, width: 300 })).toBe('reduced-motion');
    expect(whyNoCabinet({ reduced: false, hasWebGL2: false, width: 300 })).toBe('no-webgl2');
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
});
