import { describe, expect, it } from 'vitest';
import { SAFETY_ITEMS } from '~/content/demo';
import { initialSafetyState, type SafetyAction, type SafetyState, safetyReducer } from '~/lib/safety';

const KEY = 'K7QX2M4R';

function run(...actions: SafetyAction[]): SafetyState {
  return actions.reduce(safetyReducer, initialSafetyState(SAFETY_ITEMS));
}

function statusOf(state: SafetyState, key: string): string | undefined {
  return state.items.find((item) => item.key === key)?.status;
}

describe('safetyReducer', () => {
  it('trashes and restores without losing the item', () => {
    const trashed = run({ type: 'trash', key: KEY });
    expect(statusOf(trashed, KEY)).toBe('trashed');
    const restored = safetyReducer(trashed, { type: 'restore', key: KEY });
    expect(statusOf(restored, KEY)).toBe('live');
  });

  it('refuses a permanent delete whose confirm is not the exact key, and deletes nothing', () => {
    for (const confirm of ['', 'k7qx2m4r', `${KEY} `, 'R3MH7YQS']) {
      const state = run({ type: 'delete-forever', key: KEY, confirm });
      expect(statusOf(state, KEY)).toBe('live');
      expect(state.log[0]?.tone).toBe('refused');
      expect(state.log[0]?.text).toContain('NOT performed');
    }
  });

  it('deletes for good only when confirm equals the key', () => {
    const state = run({ type: 'delete-forever', key: KEY, confirm: KEY });
    expect(statusOf(state, KEY)).toBe('deleted');
    expect(state.log[0]?.tone).toBe('done');
  });

  it('can permanently delete an item that is already in the trash', () => {
    const state = run({ type: 'trash', key: KEY }, { type: 'delete-forever', key: KEY, confirm: KEY });
    expect(statusOf(state, KEY)).toBe('deleted');
  });

  it('refuses every write while writes are off, and reads are unaffected', () => {
    const off = run({ type: 'set-writes', enabled: false });
    for (const action of [
      { type: 'trash', key: KEY },
      { type: 'delete-forever', key: KEY, confirm: KEY },
    ] satisfies SafetyAction[]) {
      const next = safetyReducer(off, action);
      expect(statusOf(next, KEY)).toBe('live');
      expect(next.log[0]?.tone).toBe('refused');
    }
    const back = safetyReducer(off, { type: 'set-writes', enabled: true });
    expect(statusOf(safetyReducer(back, { type: 'trash', key: KEY }), KEY)).toBe('trashed');
  });

  it('ignores an action on an unknown or already deleted key', () => {
    const state = run({ type: 'delete-forever', key: KEY, confirm: KEY });
    expect(safetyReducer(state, { type: 'restore', key: KEY })).toBe(state);
    expect(safetyReducer(state, { type: 'trash', key: 'NOPE0000' })).toBe(state);
  });

  it('keeps the log short and newest first', () => {
    let state = initialSafetyState(SAFETY_ITEMS);
    for (let i = 0; i < 9; i += 1) state = safetyReducer(state, { type: 'set-writes', enabled: i % 2 === 0 });
    expect(state.log).toHaveLength(5);
    expect(state.log[0]?.id).toBeGreaterThan(state.log[1]?.id ?? Number.POSITIVE_INFINITY);
  });
});
