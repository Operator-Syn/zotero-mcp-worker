import { useId, useState } from 'react';
import { LIBRARIES, SEARCH_RESULTS, SELECTOR_SUGGESTIONS } from '~/content/demo';
import { type Library, resolveLibrary } from '~/lib/library';
import { ArrowMark, SquiggleMark } from './marks';
import { Reveal } from './Reveal';
import { Sheet } from './Sheet';

const SPINE_STYLE: readonly string[] = [
  'bg-red-pen text-paper h-44',
  'bg-blue-pen text-paper h-52',
  'bg-manila-deep text-ink h-40',
  'bg-ink text-paper h-48',
];

function describe(library: Library): string {
  const where = library.kind === 'user' ? `user ${library.id}` : `group ${library.id}`;
  return `${library.name} (${where}): ${library.permissions.join(', ')}`;
}

/** Type what the assistant might type; the server answers by the rules it really uses. */
export function LibraryDemo() {
  const inputId = useId();
  const [selector, setSelector] = useState('Thesis Group');
  const resolution = resolveLibrary(selector, LIBRARIES);
  const chosen = resolution.status === 'found' ? resolution.library : null;
  const lines = chosen === null ? [] : (SEARCH_RESULTS[chosen.id] ?? []);

  return (
    <section
      id="library"
      data-beat
      aria-labelledby="library-title"
      className="relative mx-auto max-w-[88rem] px-5 py-16 lg:px-10 lg:py-24"
    >
      <div className="grid items-start gap-12 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] lg:gap-16">
        <div>
          <h2
            id="library-title"
            className="font-serif text-[clamp(2.2rem,4.8vw,4.2rem)] font-bold leading-[1.02] tracking-tight"
          >
            Which library?
          </h2>
          <SquiggleMark className="mt-3 h-4 w-44 text-red-pen" />
          <p className="mt-6 max-w-xl text-[1.15rem] text-ink-soft">
            Your own library and every group your key can reach sit on one shelf, and any call can name the one it
            means. A name that does not fit is refused with the list of what exists. It never quietly lands in a
            different library.
          </p>

          <Reveal className="mt-10 max-w-[19.5rem]">
            <p className="font-pen text-[1.9rem] leading-none text-ink-soft">pull one off the shelf</p>
            <ul className="flex items-end gap-2 pt-10" aria-label="Libraries on the shelf">
              {LIBRARIES.map((library, index) => {
                const isChosen = chosen?.id === library.id;
                return (
                  <li key={library.id} className="min-w-0 max-w-[4.5rem] flex-1">
                    <button
                      type="button"
                      aria-pressed={isChosen}
                      onClick={() => setSelector(library.kind === 'user' ? 'mine' : library.name)}
                      className={`w-full rounded-t-sm px-1 pb-3 pt-4 font-serif text-[0.95rem] font-bold shadow-[0_8px_12px_-8px_rgb(70_48_12/0.6)] transition-transform duration-(--dur-base) ease-[var(--ease-spring)] [text-orientation:mixed] [writing-mode:vertical-rl] ${isChosen ? '-translate-y-7' : 'hover:-translate-y-3'} ${SPINE_STYLE[index % SPINE_STYLE.length] ?? ''}`}
                    >
                      {library.name}
                    </button>
                  </li>
                );
              })}
            </ul>
            <div
              aria-hidden="true"
              className="h-3 rounded-sm bg-manila-deep shadow-[0_6px_10px_-6px_rgb(70_48_12/0.5)]"
            />
          </Reveal>
        </div>

        <Reveal delay={80} from="right">
          <Sheet tilt={0.9} lean={1.8} tape={['top-right']} className="px-6 pb-8 pt-8 sm:px-9">
            <label htmlFor={inputId} className="block font-pen text-[2rem] leading-none text-red-pen">
              what would it type?
            </label>
            <input
              id={inputId}
              value={selector}
              onChange={(event) => setSelector(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className="mt-2 w-full border-0 border-b-2 border-ink bg-transparent px-1 py-2 font-code text-lg text-ink focus:border-blue-pen"
            />
            <ul className="mt-4 flex flex-wrap gap-2" aria-label="Things to try">
              {SELECTOR_SUGGESTIONS.map((suggestion) => (
                <li key={suggestion}>
                  <button
                    type="button"
                    onClick={() => setSelector(suggestion)}
                    className="rounded-sm border border-manila-deep bg-manila/60 px-2.5 py-1 font-code text-[0.8rem] transition-colors duration-(--dur-tick) hover:bg-manila pointer-coarse:min-h-11"
                  >
                    {suggestion}
                  </button>
                </li>
              ))}
            </ul>

            <div className="printout mt-7 py-5" aria-live="polite">
              <p className="break-words font-code text-[0.8rem] leading-relaxed text-ink-soft">
                zotero_search {'{'} query: "sampling", library: {JSON.stringify(selector.trim())} {'}'}
              </p>
              <div key={`${resolution.status}-${chosen?.id ?? selector}`} className="mt-3 animate-rise">
                {resolution.status === 'found' && chosen !== null ? (
                  <>
                    <p className="font-code text-[0.85rem] font-bold text-blue-pen">{describe(chosen)}</p>
                    <ul className="mt-3 space-y-1.5 font-code text-[0.8rem] leading-snug text-ink">
                      {lines.map((line) => (
                        <li key={line.key} className="break-words">
                          {line.key} | {line.author} ({line.year}) | {line.title} | {line.type}
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <>
                    <p className="font-pen text-[1.9rem] leading-[0.95] text-red-pen">
                      refused, and nothing was searched
                    </p>
                    <p className="mt-2 break-words font-code text-[0.8rem] leading-snug text-red-pen">
                      {resolution.status === 'refused' ? resolution.message : ''}
                    </p>
                  </>
                )}
              </div>
            </div>
            <ArrowMark className="pointer-events-none absolute -left-12 top-24 hidden size-14 rotate-[200deg] text-red-pen/70 xl:block" />
          </Sheet>
        </Reveal>
      </div>
    </section>
  );
}
