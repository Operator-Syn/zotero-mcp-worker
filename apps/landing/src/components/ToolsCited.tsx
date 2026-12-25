import { useState } from 'react';
import { TOOLS, type ToolAccess, type ToolDefinition, toolsWithAccess } from '~/content/tools';
import { DeleMark, SquiggleMark, StrikeMark } from './marks';
import { Reveal } from './Reveal';
import { Sheet } from './Sheet';

type Filter = 'all' | ToolAccess;

const FILTERS: readonly { readonly id: Filter; readonly label: string; readonly count: number }[] = [
  { id: 'all', label: 'All', count: TOOLS.length },
  { id: 'read', label: 'Read', count: toolsWithAccess('read').length },
  { id: 'write', label: 'Write', count: toolsWithAccess('write').length },
];

function matches(tool: ToolDefinition, filter: Filter): boolean {
  return filter === 'all' || tool.access === filter;
}

function Reversibility({ tool }: { readonly tool: ToolDefinition }) {
  if (tool.reversibility === 'recoverable') {
    return (
      <span className="ml-3 inline-flex items-center gap-1.5 whitespace-nowrap font-pen text-[1.25rem] leading-none text-blue-pen">
        <StrikeMark className="h-4 w-8" /> recoverable
      </span>
    );
  }
  if (tool.reversibility === 'permanent') {
    return (
      <span className="ml-3 inline-flex items-center gap-1.5 whitespace-nowrap font-pen text-[1.25rem] leading-none text-red-pen">
        <DeleMark className="h-5 w-8" /> needs the exact key
      </span>
    );
  }
  return null;
}

/** A summary marks an argument name in backticks; it is set in the code face, so the marks themselves never print. */
function withCode(summary: string) {
  return summary.split('`').map((part, index) =>
    index % 2 === 1 ? (
      <code key={part} className="font-code text-[0.9em]">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

/** All twenty tools, set as a bibliography. The filter dims what does not match, so nothing jumps. */
export function ToolsCited() {
  const [filter, setFilter] = useState<Filter>('all');

  return (
    <section
      id="tools"
      data-beat
      aria-labelledby="tools-title"
      className="relative mx-auto max-w-[88rem] px-5 py-16 lg:px-10 lg:py-24"
    >
      <Reveal>
        <Sheet
          tilt={0.4}
          lean={1.2}
          tone="ruled"
          tape={['top-left', 'top-right']}
          className="px-6 pb-12 pt-12 sm:px-10 lg:px-16"
        >
          <div className="flex flex-wrap items-end justify-between gap-6">
            <div>
              <h2
                id="tools-title"
                className="font-serif text-[clamp(2.2rem,4.8vw,4.2rem)] font-bold leading-[1.02] tracking-tight"
              >
                Works cited
              </h2>
              <SquiggleMark className="mt-3 h-4 w-40 text-blue-pen" />
              <p className="mt-5 max-w-2xl text-[1.1rem] text-ink-soft">
                Twenty tools, twelve to read and eight to write. Every one takes an optional library, so the assistant
                can say which.
              </p>
            </div>

            <fieldset className="flex items-end gap-2 border-0 p-0">
              <legend className="sr-only">Show tools</legend>
              {FILTERS.map(({ id, label, count }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={filter === id}
                  onClick={() => setFilter(id)}
                  className="folder-tab"
                >
                  {label} <span className="font-normal opacity-70">{count}</span>
                </button>
              ))}
            </fieldset>
          </div>

          <ol className="mt-10 gap-x-14 xl:columns-2">
            {TOOLS.map((tool, index) => {
              const shown = matches(tool, filter);
              return (
                <li
                  key={tool.name}
                  data-match={shown}
                  className={`grid break-inside-avoid grid-cols-[2.5rem_minmax(0,1fr)] pb-5 leading-[1.6] transition-all duration-(--dur-base) ${shown ? 'opacity-100' : 'opacity-20 saturate-0'}`}
                >
                  <span aria-hidden="true" className="select-none font-pen text-[1.5rem] leading-[1.2] text-ink-soft">
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <div>
                    <p className="flex flex-wrap items-center gap-x-2">
                      <code
                        className={`font-code text-[0.9rem] font-bold ${tool.access === 'write' ? 'text-red-pen' : 'text-blue-pen'}`}
                      >
                        {tool.name}
                      </code>
                      <span className="rounded-sm border border-ink/30 px-1.5 text-[0.68rem] uppercase leading-5 tracking-[0.16em] text-ink-soft">
                        {tool.access}
                      </span>
                      <Reversibility tool={tool} />
                    </p>
                    <p className="mt-0.5 text-[1rem] text-ink">{withCode(tool.summary)}</p>
                  </div>
                </li>
              );
            })}
          </ol>
        </Sheet>
      </Reveal>
    </section>
  );
}
