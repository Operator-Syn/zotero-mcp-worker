export type ItemStatus = 'live' | 'trashed' | 'deleted';

export interface DemoItem {
  readonly key: string;
  readonly title: string;
  readonly status: ItemStatus;
}

export type LogTone = 'done' | 'refused';

export interface LogEntry {
  readonly id: number;
  readonly tone: LogTone;
  readonly text: string;
}

export interface SafetyState {
  readonly writesEnabled: boolean;
  readonly items: readonly DemoItem[];
  readonly log: readonly LogEntry[];
  readonly nextLogId: number;
}

export type SafetyAction =
  | { readonly type: 'set-writes'; readonly enabled: boolean }
  | { readonly type: 'trash'; readonly key: string }
  | { readonly type: 'restore'; readonly key: string }
  | { readonly type: 'delete-forever'; readonly key: string; readonly confirm: string }
  | { readonly type: 'reset'; readonly items: readonly DemoItem[] };

const LOG_LIMIT = 5;

export function initialSafetyState(items: readonly DemoItem[]): SafetyState {
  return { writesEnabled: true, items, log: [], nextLogId: 1 };
}

function note(state: SafetyState, tone: LogTone, text: string, items: readonly DemoItem[] = state.items): SafetyState {
  const entry: LogEntry = { id: state.nextLogId, tone, text };
  return {
    ...state,
    items,
    log: [entry, ...state.log].slice(0, LOG_LIMIT),
    nextLogId: state.nextLogId + 1,
  };
}

function withStatus(items: readonly DemoItem[], key: string, status: ItemStatus): readonly DemoItem[] {
  return items.map((item) => (item.key === key ? { ...item, status } : item));
}

/**
 * The three fences the server puts around a write, as one reducer: a switch that turns every write off, trash
 * as the ordinary way to remove something, and a permanent delete that refuses unless `confirm` is the exact key.
 * The wording of each refusal follows the server's own.
 */
export function safetyReducer(state: SafetyState, action: SafetyAction): SafetyState {
  if (action.type === 'reset') return initialSafetyState(action.items);
  if (action.type === 'set-writes') {
    return note(
      { ...state, writesEnabled: action.enabled },
      'done',
      action.enabled ? 'Writes are on.' : 'Writes are switched off. Reading still works.',
    );
  }

  const item = state.items.find((candidate) => candidate.key === action.key);
  if (!item || item.status === 'deleted') return state;

  if (!state.writesEnabled) {
    return note(state, 'refused', 'Writes are disabled on this server. No request was made; use the read tools only.');
  }

  switch (action.type) {
    case 'trash':
      if (item.status !== 'live') return state;
      return note(
        state,
        'done',
        `${item.key} moved to the trash. It can be restored.`,
        withStatus(state.items, item.key, 'trashed'),
      );
    case 'restore':
      if (item.status !== 'trashed') return state;
      return note(state, 'done', `${item.key} is back in the library.`, withStatus(state.items, item.key, 'live'));
    case 'delete-forever': {
      if (action.confirm !== item.key) {
        const given = action.confirm === '' ? ' (none given)' : ` (got "${action.confirm}")`;
        return note(
          state,
          'refused',
          `Refused: deleting ${item.key} is permanent and was NOT performed. Set "confirm" to exactly "${item.key}" to proceed${given}. No request was made.`,
        );
      }
      return note(
        state,
        'done',
        `${item.key} deleted for good. It is gone from the library and the trash. No undo.`,
        withStatus(state.items, item.key, 'deleted'),
      );
    }
  }
}
