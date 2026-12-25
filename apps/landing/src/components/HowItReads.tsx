import type { ToolName } from '~/content/tools';
import { CaretMark, SquiggleMark } from './marks';
import { Reveal } from './Reveal';
import { Sheet } from './Sheet';

interface Step {
  readonly id: string;
  readonly word: string;
  readonly heading: string;
  readonly body: string;
  readonly tools: readonly ToolName[];
  readonly pen: string;
  readonly tilt: number;
  readonly placement: string;
  readonly tone: 'new' | 'old' | 'ruled';
}

const STEPS: readonly Step[] = [
  {
    id: 'find',
    word: 'find',
    heading: 'Ask in plain words.',
    body: 'Say what you remember: half a title, an author, a year, a sentence from the paper. The assistant searches titles, creators and years, or the indexed full text, in your own library and in every group you belong to.',
    tools: ['zotero_search', 'zotero_collections', 'zotero_tags'],
    pen: 'text-red-pen',
    tilt: -1.4,
    placement: 'lg:col-span-7 lg:col-start-1',
    tone: 'new',
  },
  {
    id: 'read',
    word: 'read',
    heading: 'Read the record, not a summary of it.',
    body: 'The full entry with abstract and tags. The notes you wrote. Your PDF highlights with the quoted text, the page and your comment. The indexed text of the paper, whole or a window at a time. Or one rendered page, when the figure is the point.',
    tools: ['zotero_get_item', 'zotero_get_note', 'zotero_get_annotations', 'zotero_fulltext', 'zotero_pdf_pages'],
    pen: 'text-blue-pen',
    tilt: 1.6,
    placement: 'lg:col-span-6 lg:col-start-7 lg:-mt-6',
    tone: 'old',
  },
  {
    id: 'cite',
    word: 'cite',
    heading: 'Cite from the record, not from memory.',
    body: 'A bibliography entry and an in-text citation in any CSL style, built from the fields in your library. A wrong year is then a typo in Zotero, not something the assistant recalled badly.',
    tools: ['zotero_citation'],
    pen: 'text-ink',
    tilt: -0.8,
    placement: 'lg:col-span-7 lg:col-start-3 lg:-mt-4',
    tone: 'ruled',
  },
];

/** The three things the assistant does with a library it can actually reach, as a stack of marked-up sheets. */
export function HowItReads() {
  return (
    <section
      id="how"
      aria-labelledby="how-title"
      className="relative mx-auto max-w-[88rem] px-5 py-16 lg:px-10 lg:py-24"
    >
      <div className="max-w-3xl">
        <h2
          id="how-title"
          className="font-serif text-[clamp(2.2rem,4.8vw,4.2rem)] font-bold leading-[1.02] tracking-tight"
        >
          Find it. Read it. Cite it.
        </h2>
        <SquiggleMark className="mt-3 h-4 w-48 text-blue-pen" />
        <p className="mt-6 max-w-2xl text-[1.15rem] text-ink-soft">
          Zotero’s own connection only answers on the machine running Zotero, so an assistant in the cloud cannot see
          your library. This server sits in the middle and lets it in, through the Zotero web API, using a key you make
          yourself.
        </p>
      </div>

      <div className="mt-14 grid gap-12 lg:grid-cols-12 lg:gap-x-10 lg:gap-y-10">
        {STEPS.map((step, index) => (
          <Reveal key={step.id} delay={index * 70} from={index % 2 === 0 ? 'left' : 'right'} className={step.placement}>
            <Sheet
              tilt={step.tilt}
              lean={2}
              tone={step.tone}
              tape={index % 2 === 0 ? ['top-left'] : ['top-right']}
              className="px-7 pb-8 pt-7 sm:px-10"
            >
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-5">
                <p aria-hidden="true" className={`font-pen text-[5.5rem] leading-[0.8] ${step.pen}`}>
                  {step.word}
                </p>
                <div className="min-w-0 pt-2">
                  <h3 data-beat className="font-serif text-2xl font-bold leading-tight sm:text-[1.7rem]">
                    {step.heading}
                  </h3>
                  <p className="mt-3 text-[1.08rem] leading-[1.75] text-ink-soft">{step.body}</p>
                </div>
              </div>
              <ul className="mt-6 flex flex-wrap items-center gap-2 border-t border-dashed border-ink/30 pt-4">
                <li aria-hidden="true">
                  <CaretMark className="size-6 text-red-pen" />
                </li>
                {step.tools.map((tool) => (
                  <li
                    key={tool}
                    className="rounded-sm border border-manila-deep bg-manila/60 px-2 py-0.5 font-code text-[0.78rem] tracking-tight text-ink"
                  >
                    {tool}
                  </li>
                ))}
              </ul>
            </Sheet>
          </Reveal>
        ))}
      </div>
    </section>
  );
}
