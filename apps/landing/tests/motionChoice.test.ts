import { describe, expect, it } from 'vitest';
import { isMotionReduced, parseMotionChoice } from '~/lib/motion';

describe('parseMotionChoice', () => {
  it('accepts exactly on and off', () => {
    expect(parseMotionChoice('on')).toBe('on');
    expect(parseMotionChoice('off')).toBe('off');
  });

  it('treats anything else as no choice: nothing stored, a stale value, a hand-edited value', () => {
    for (const raw of [null, '', 'ON', 'true', 'reduce', ' on', 'off ']) expect(parseMotionChoice(raw)).toBeNull();
  });
});

describe('isMotionReduced', () => {
  it('is on by default when the system does not ask for less', () => {
    expect(isMotionReduced(null, false)).toBe(false);
  });

  it('follows the system when it asks for less and the visitor has not chosen', () => {
    expect(isMotionReduced(null, true)).toBe(true);
  });

  it("lets the visitor's own choice win over the system, both ways", () => {
    expect(isMotionReduced('on', true)).toBe(false);
    expect(isMotionReduced('off', false)).toBe(true);
  });

  it('agrees with itself when choice and system line up', () => {
    expect(isMotionReduced('on', false)).toBe(false);
    expect(isMotionReduced('off', true)).toBe(true);
  });
});
