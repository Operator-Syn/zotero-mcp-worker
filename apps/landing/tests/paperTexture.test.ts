import { describe, expect, it } from 'vitest';
import { MARK_ALPHA_MAX, MARK_ALPHA_MIN, mulberry32, planSheet } from '../src/lib/paperTexture';
import { SHEET_COUNT } from '../src/lib/stack';

const sheets = Array.from({ length: SHEET_COUNT }, (_, index) => planSheet(index));

describe('mulberry32', () => {
  it('is the same sequence for the same seed, in [0, 1)', () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    for (let step = 0; step < 50; step += 1) {
      const value = a();
      expect(value).toBe(b());
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});

describe('planSheet', () => {
  it('is the same sheet on every visit', () => {
    expect(planSheet(2)).toEqual(planSheet(2));
  });

  it('gives every sheet its own face', () => {
    expect(new Set(sheets.map((sheet) => sheet.seed)).size).toBe(SHEET_COUNT);
    expect(new Set(sheets.map((sheet) => JSON.stringify(sheet.marks))).size).toBe(SHEET_COUNT);
    expect(new Set(sheets.map((sheet) => sheet.tone.toFixed(3))).size).toBe(SHEET_COUNT);
  });

  it('keeps every mark on the sheet and faint, so text on the bare desk stays legible', () => {
    for (const sheet of sheets) {
      expect(sheet.marks.length).toBeGreaterThanOrEqual(3);
      expect(new Set(sheet.marks.map((mark) => mark.kind)).size).toBe(sheet.marks.length);
      for (const mark of sheet.marks) {
        expect(mark.alpha).toBeGreaterThanOrEqual(MARK_ALPHA_MIN);
        expect(mark.alpha).toBeLessThanOrEqual(MARK_ALPHA_MAX);
        expect(mark.x - mark.width / 2).toBeGreaterThan(0);
        expect(mark.x + mark.width / 2).toBeLessThan(1);
        expect(mark.y).toBeGreaterThan(0.05);
        expect(mark.y).toBeLessThan(0.95);
      }
    }
  });

  it('keeps the ruling, margin line and text inside the sheet', () => {
    for (const sheet of sheets) {
      expect(sheet.tone).toBeGreaterThanOrEqual(0);
      expect(sheet.tone).toBeLessThan(1);
      expect(sheet.marginX).toBeGreaterThan(0.05);
      expect(sheet.marginX).toBeLessThan(0.3);
      expect(sheet.lines.length).toBeGreaterThan(8);
      for (const line of sheet.lines) {
        expect(line.y).toBeGreaterThan(0);
        expect(line.y).toBeLessThan(1);
        expect(line.x1).toBeGreaterThan(line.x0);
        expect(line.x1).toBeLessThan(1);
      }
    }
  });

  it('pins the red-pen ceiling itself, because the test above compares marks to the constant and cannot catch it moving', () => {
    // The legibility rule (text on the bare desk stays as readable as today) rests on this number. A review found the
    // suite stayed green with the cap at 0.95, so the number is held here, not only the marks against it.
    expect(MARK_ALPHA_MAX).toBeLessThanOrEqual(0.3);
    expect(MARK_ALPHA_MIN).toBeLessThanOrEqual(MARK_ALPHA_MAX);
  });
});
