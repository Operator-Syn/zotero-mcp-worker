import { describe, expect, it } from 'vitest';
import { leanToward } from '~/lib/tilt';

const BOX = { left: 100, top: 200, width: 400, height: 200 };

describe('leanToward', () => {
  it('is flat with the pointer at the centre', () => {
    expect(leanToward(BOX, 300, 300, 4)).toEqual({ rx: 0, ry: 0 });
  });

  it('turns toward the side the pointer is on, by the full amount at the edge', () => {
    expect(leanToward(BOX, 500, 300, 4).ry).toBe(4);
    expect(leanToward(BOX, 100, 300, 4).ry).toBe(-4);
  });

  it('tips the edge nearest the pointer toward it: pointer at the top leans positive about x', () => {
    expect(leanToward(BOX, 300, 200, 4).rx).toBe(4);
    expect(leanToward(BOX, 300, 400, 4).rx).toBe(-4);
  });

  it('scales linearly between the centre and the edge', () => {
    expect(leanToward(BOX, 400, 300, 4).ry).toBe(2);
  });

  it('holds a pointer outside the box at the edge instead of leaning further', () => {
    expect(leanToward(BOX, 9999, -9999, 4)).toEqual({ rx: 4, ry: 4 });
  });

  it('is flat for a box with no size rather than dividing by zero', () => {
    expect(leanToward({ left: 0, top: 0, width: 0, height: 0 }, 5, 5, 4)).toEqual({ rx: 0, ry: 0 });
  });
});
