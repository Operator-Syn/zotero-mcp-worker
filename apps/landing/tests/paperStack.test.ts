import { describe, expect, it } from 'vitest';
import {
  createTrailing,
  environmentFrom,
  poseSettled,
  readNavigatorHints,
  shouldIdle,
  type Timers,
} from '../src/lib/paperStack';
import { whyNot3d } from '../src/lib/stack';

describe('readNavigatorHints', () => {
  it('reads what the browser says', () => {
    expect(readNavigatorHints({ connection: { saveData: true }, deviceMemory: 4, hardwareConcurrency: 8 })).toEqual({
      saveData: true,
      deviceMemoryGb: 4,
      cpuThreads: 8,
    });
  });

  it('reads a browser that says nothing as "does not say", never as a number or a flag', () => {
    expect(readNavigatorHints({})).toEqual({ saveData: false, deviceMemoryGb: null, cpuThreads: null });
    expect(readNavigatorHints(undefined)).toEqual({ saveData: false, deviceMemoryGb: null, cpuThreads: null });
  });

  it('rejects values of the wrong kind rather than trusting them', () => {
    expect(readNavigatorHints({ connection: { saveData: 'yes' }, deviceMemory: '8', hardwareConcurrency: 0 })).toEqual({
      saveData: false,
      deviceMemoryGb: null,
      cpuThreads: null,
    });
    expect(readNavigatorHints({ connection: null, deviceMemory: Number.NaN })).toEqual({
      saveData: false,
      deviceMemoryGb: null,
      cpuThreads: null,
    });
  });

  it('feeds whyNot3d: a missing hint never withholds, a poor one does', () => {
    const none = readNavigatorHints({});
    expect(whyNot3d(environmentFrom(false, 1440, true, none))).toBeNull();
    expect(whyNot3d(environmentFrom(false, 1440, true, readNavigatorHints({ deviceMemory: 2 })))).toBe('low-memory');
    expect(whyNot3d(environmentFrom(false, 1440, true, readNavigatorHints({ hardwareConcurrency: 2 })))).toBe(
      'few-cores',
    );
    expect(whyNot3d(environmentFrom(false, 1440, true, readNavigatorHints({ connection: { saveData: true } })))).toBe(
      'save-data',
    );
  });
});

describe('poseSettled', () => {
  const pose = { x: 0, y: 0, z: 0, rotX: 0, rotY: 0, rotZ: 0, bend: 0 };
  it('is true within epsilon on every field and false when any field is past it', () => {
    expect(poseSettled(pose, { ...pose, bend: 4e-4 }, 5e-4)).toBe(true);
    expect(poseSettled(pose, { ...pose, rotZ: -6e-4 }, 5e-4)).toBe(false);
  });
});

describe('shouldIdle', () => {
  it('needs both: everything settled and a quiet second', () => {
    expect(shouldIdle(true, 2000, 900, 1000)).toBe(true);
    expect(shouldIdle(true, 1800, 900, 1000)).toBe(false);
    expect(shouldIdle(false, 5000, 0, 1000)).toBe(false);
  });
});

describe('createTrailing', () => {
  function fakeTimers() {
    const pending = new Map<number, { at: number; run: () => void }>();
    let now = 0;
    let next = 1;
    const timers: Timers = {
      set(run, delay) {
        const id = next;
        next += 1;
        pending.set(id, { at: now + delay, run });
        return id;
      },
      clear(id) {
        pending.delete(id);
      },
    };
    const advance = (ms: number) => {
      now += ms;
      for (const [id, entry] of [...pending]) {
        if (entry.at <= now) {
          pending.delete(id);
          entry.run();
        }
      }
    };
    return { timers, advance };
  }

  it('runs once after a burst of calls goes quiet', () => {
    const { timers, advance } = fakeTimers();
    let runs = 0;
    const trailing = createTrailing(
      () => {
        runs += 1;
      },
      150,
      timers,
    );
    trailing.call();
    advance(100);
    trailing.call();
    advance(100);
    expect(runs).toBe(0);
    advance(60);
    expect(runs).toBe(1);
    advance(1000);
    expect(runs).toBe(1);
  });

  it('does not run after it is cancelled', () => {
    const { timers, advance } = fakeTimers();
    let runs = 0;
    const trailing = createTrailing(
      () => {
        runs += 1;
      },
      150,
      timers,
    );
    trailing.call();
    trailing.cancel();
    advance(500);
    expect(runs).toBe(0);
  });
});
