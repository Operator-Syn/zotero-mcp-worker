import { type FormEvent, useId, useReducer, useState } from 'react';
import { SAFETY_ITEMS } from '~/content/demo';
import { type DemoItem, initialSafetyState, type SafetyAction, safetyReducer } from '~/lib/safety';
import { DeleMark, SquiggleMark, StetMark, StrikeMark } from './marks';
import { Reveal } from './Reveal';
import { Sheet } from './Sheet';

interface ItemRowProps {
  readonly item: DemoItem;
  readonly dispatch: (action: SafetyAction) => void;
}

function ItemRow({ item, dispatch }: ItemRowProps) {
  const inputId = useId();
  const [asking, setAsking] = useState(false);
  const [typed, setTyped] = useState('');

  if (item.status === 'deleted') {
    return (
      <li className="flex min-h-[5.5rem] items-center gap-4 border-b border-dashed border-ink/30 py-4">
        <span className="stamp animate-stamp text-[0.8rem] text-red-pen">Deleted, no undo</span>
        <code className="font-code text-[0.8rem] text-ink-soft line-through">{item.key}</code>
      </li>
    );
  }

  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    dispatch({ type: 'delete-forever', key: item.key, confirm: typed });
    setTyped('');
  }

  const trashed = item.status === 'trashed';

  return (
    <li className="border-b border-dashed border-ink/30 py-4">
      <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
        <div className="min-w-0 flex-1 basis-60">
          <p
            className={`font-serif text-[1.05rem] leading-snug transition-colors duration-(--dur-fast) ${trashed ? 'text-ink-soft' : ''}`}
          >
            <span className="strike" data-struck={trashed}>
              {item.title}
            </span>
          </p>
          <p className="mt-1 font-code text-[0.75rem] text-ink-soft">
            {item.key}, {trashed ? 'in the trash' : 'in the library'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {trashed ? (
            <button
              type="button"
              className="pen-button pen-button-blue pen-button-small"
              onClick={() => dispatch({ type: 'restore', key: item.key })}
            >
              stet
            </button>
          ) : (
            <button
              type="button"
              className="pen-button pen-button-small"
              onClick={() => dispatch({ type: 'trash', key: item.key })}
            >
              strike
            </button>
          )}
          <button
            type="button"
            aria-expanded={asking}
            onClick={() => setAsking((open) => !open)}
            className="min-h-11 font-pen text-[1.5rem] leading-none text-ink underline decoration-red-pen decoration-2 underline-offset-4 hover:text-red-pen"
          >
            delete for good…
          </button>
        </div>
      </div>

      {asking && (
        <form onSubmit={confirm} className="mt-3 animate-rise border-l-4 border-red-pen/50 pl-4">
          <label htmlFor={inputId} className="block text-[0.9rem] text-ink-soft">
            There is no undo. Type the key, <code className="font-code text-[0.85em] text-ink">{item.key}</code>, to
            confirm.
          </label>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <input
              id={inputId}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className="min-w-0 flex-1 basis-40 border-0 border-b-2 border-ink bg-transparent px-1 py-1 font-code text-base focus:border-blue-pen"
            />
            <button type="submit" className="pen-button pen-button-small">
              confirm
            </button>
          </div>
        </form>
      )}
    </li>
  );
}

const LEGEND = [
  {
    Mark: StrikeMark,
    color: 'text-red-pen',
    text: 'Strike it. The item goes to the Zotero trash, and it can be put back.',
  },
  { Mark: StetMark, color: 'text-blue-pen', text: 'Stet. It stands, and the trashed item is restored.' },
  {
    Mark: DeleMark,
    color: 'text-ink',
    text: 'Delete for good. Refused unless the assistant repeats the exact key, because there is no undo.',
  },
] as const;

/** The three fences around a write, live: a global switch, trash by default, and a confirm that must match. */
export function SafetyDemo() {
  const [state, dispatch] = useReducer(safetyReducer, SAFETY_ITEMS, initialSafetyState);
  const switchId = useId();

  return (
    <section
      id="safety"
      data-beat
      aria-labelledby="safety-title"
      className="relative mx-auto max-w-[88rem] px-5 py-16 lg:px-10 lg:py-24"
    >
      <div className="grid items-start gap-12 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)] lg:gap-16">
        <div>
          <h2
            id="safety-title"
            className="font-serif text-[clamp(2.2rem,4.8vw,4.2rem)] font-bold leading-[1.02] tracking-tight"
          >
            Safe to let it write.
          </h2>
          <SquiggleMark className="mt-3 h-4 w-52 text-red-pen" />
          <p className="mt-6 max-w-xl text-[1.15rem] text-ink-soft">
            Reading is the main job, but the assistant can also file and tidy. Every way of removing something follows a
            proofreader’s marks, and the dangerous one is fenced.
          </p>

          <ul className="mt-9 space-y-6">
            {LEGEND.map(({ Mark, color, text }, index) => (
              <li key={text}>
                <Reveal delay={index * 60} from="left" className="flex items-start gap-5">
                  <Mark className={`mt-1 h-9 w-24 shrink-0 ${color}`} delay={index * 110} />
                  <p className="text-[1.05rem] text-ink">{text}</p>
                </Reveal>
              </li>
            ))}
          </ul>

          <p className="mt-9 max-w-xl text-[1.02rem] text-ink-soft">
            Every change also checks the item’s version first, so an edit made somewhere else is not overwritten blind.
            And the server has a switch that turns every write off while reading carries on. You decide what the key can
            touch when you make it at zotero.org.
          </p>
        </div>

        <Reveal delay={80} from="right">
          <Sheet
            tilt={-0.9}
            lean={1.8}
            tone="old"
            tape={['top-left', 'bottom-right']}
            className="px-6 pb-8 pt-8 sm:px-9"
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <h3 className="font-pen text-[2.2rem] leading-none text-blue-pen">try to break it</h3>
              <div className="flex items-center gap-3">
                <label htmlFor={switchId} className="font-pen text-[1.7rem] leading-none text-ink">
                  writes {state.writesEnabled ? 'on' : 'off'}
                </label>
                <button
                  id={switchId}
                  type="button"
                  role="switch"
                  aria-checked={state.writesEnabled}
                  onClick={() => dispatch({ type: 'set-writes', enabled: !state.writesEnabled })}
                  className={`relative h-8 w-16 rounded-full border-2 border-ink transition-colors duration-(--dur-fast) ${state.writesEnabled ? 'bg-blue-pen' : 'bg-ink/20'}`}
                >
                  <span
                    aria-hidden="true"
                    className={`absolute top-0.5 size-6 rounded-full border-2 border-ink bg-paper transition-all duration-(--dur-fast) ${state.writesEnabled ? 'left-[2.1rem]' : 'left-0.5'}`}
                  />
                </button>
              </div>
            </div>

            <ul className="mt-4">
              {state.items.map((item) => (
                <ItemRow key={item.key} item={item} dispatch={dispatch} />
              ))}
            </ul>

            <div className="mt-5 min-h-[7.5rem]" aria-live="polite">
              {state.log.length === 0 ? (
                <p className="font-pen text-[1.6rem] leading-[0.95] text-ink-soft">
                  Strike one, then try to delete another with the wrong key. Then switch writes off.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {state.log.map((entry) => (
                    <li
                      key={entry.id}
                      className={`animate-ink-wipe break-words font-code text-[0.82rem] leading-snug ${entry.tone === 'refused' ? 'text-red-pen' : 'text-blue-pen'}`}
                    >
                      {entry.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="mt-4 flex items-center justify-end gap-4">
              <button
                type="button"
                onClick={() => dispatch({ type: 'reset', items: SAFETY_ITEMS })}
                className="min-h-11 font-pen text-[1.5rem] leading-none text-ink underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-blue-pen"
              >
                start again
              </button>
            </div>
          </Sheet>
        </Reveal>
      </div>
    </section>
  );
}
