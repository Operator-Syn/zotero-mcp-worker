import { useCallback, useEffect, useRef, useState } from 'react';
import { CLAIMS, type MarginClaim } from '~/content/demo';
import { useInView } from '~/hooks/useInView';
import { usePrefersReducedMotion } from '~/hooks/usePrefersReducedMotion';
import { InterestForm } from './InterestForm';
import { ArrowMark, BurstMark, CircleMark, CoffeeRing, PaperClip, SpiralMark, SquiggleMark, TickMark } from './marks';
import { Sheet } from './Sheet';

const AUTO_RESOLVE_MS = 900;

interface ClaimParagraphProps {
  readonly claim: MarginClaim;
  readonly number: number;
  readonly resolved: boolean;
  readonly onResolve: (id: string) => void;
}

function ClaimParagraph({ claim, number, resolved, onResolve }: ClaimParagraphProps) {
  const spanId = `claim-${claim.id}`;
  return (
    <div className="grid gap-x-6 gap-y-1 lg:grid-cols-[minmax(0,1fr)_9.5rem]">
      <p className="font-serif text-[1.12rem] leading-[1.8] text-ink sm:text-[1.2rem]">
        {claim.before}
        <span id={spanId} className="marker" data-resolved={resolved}>
          {claim.claim}
        </span>
        {resolved && <sup className="ml-0.5 animate-tally font-serif text-sm font-bold text-blue-pen">{number}</sup>}
        {claim.after}
      </p>

      <div className="relative -mt-1 lg:mt-1">
        <button
          type="button"
          disabled={resolved}
          onClick={() => onResolve(claim.id)}
          aria-describedby={spanId}
          aria-label={resolved ? `${claim.pen} Answered` : `${claim.pen} Ask the assistant to find the source`}
          style={{ '--note-tilt': `${number % 2 === 0 ? 3 : -3}deg`, rotate: `${number % 2 === 0 ? 3 : -3}deg` }}
          className="pen-note group relative block text-left disabled:opacity-60"
        >
          <span className="strike text-[2.35rem] sm:text-[2.7rem]" data-struck={resolved}>
            {claim.pen}
          </span>
          {!resolved && (
            <span className="block font-pen text-xl text-ink-soft transition-opacity group-hover:opacity-100 lg:opacity-0">
              press to ask
            </span>
          )}
        </button>
        {resolved ? (
          <TickMark className="absolute -right-1 top-0 size-9 text-blue-pen lg:-left-1 lg:right-auto lg:top-9" />
        ) : (
          <ArrowMark className="absolute -left-12 top-1 hidden size-12 text-red-pen/70 lg:block" />
        )}
      </div>
    </div>
  );
}

function Footnote({ claim, number, resolved }: { claim: MarginClaim; number: number; resolved: boolean }) {
  const { answer } = claim;
  return (
    <li className="grid min-h-[4.4rem] grid-cols-[1.4rem_minmax(0,1fr)] gap-2">
      <span className={`font-bold ${resolved ? 'text-blue-pen' : 'text-ink-soft/40'}`}>{number}</span>
      {resolved ? (
        <div className="animate-ink-wipe text-blue-pen">
          <p>{answer.citation}</p>
          <p className="mt-1 font-pen text-[1.4rem] leading-none text-blue-pen/90">
            found with <code className="font-code text-[0.7em] tracking-tight">{answer.tool}</code> in {answer.library}
            {answer.quote !== undefined && <span className="ml-2 text-ink-soft">{answer.quote}</span>}
          </p>
        </div>
      ) : (
        <p aria-hidden="true" className="select-none text-ink-soft/30">
          ····················································
        </p>
      )}
    </li>
  );
}

/** The first viewport: a thesis page handed back with questions in the margin, and the pitch beside it. */
export function Hero() {
  const reduced = usePrefersReducedMotion();
  const { ref: sectionRef, inView } = useInView<HTMLElement>({ rootMargin: '0px', threshold: 0.15 });
  const [resolved, setResolved] = useState<ReadonlySet<string>>(() => new Set());
  const touched = useRef(false);

  const resolveByHand = useCallback((id: string) => {
    touched.current = true;
    setResolved((previous) => new Set(previous).add(id));
  }, []);

  // The draft goes back to unsourced once it has fully left the screen, so scrolling back up replays the moment.
  useEffect(() => {
    if (inView) return;
    touched.current = false;
    setResolved((previous) => (previous.size === 0 ? previous : new Set()));
  }, [inView]);

  // One authored moment: the first note answers itself, so a visitor sees what pressing does.
  useEffect(() => {
    if (reduced || !inView) return undefined;
    const first = CLAIMS[0];
    if (first === undefined) return undefined;
    const timer = window.setTimeout(() => {
      if (!touched.current) setResolved((previous) => new Set(previous).add(first.id));
    }, AUTO_RESOLVE_MS);
    return () => window.clearTimeout(timer);
  }, [reduced, inView]);

  const unsourced = CLAIMS.length - resolved.size;

  return (
    <section
      ref={sectionRef}
      id="draft"
      data-beat
      aria-labelledby="hero-title"
      className="relative mx-auto max-w-[88rem] px-5 pb-16 pt-10 lg:px-10 lg:pb-24 lg:pt-14"
    >
      <div className="grid items-start gap-12 lg:grid-cols-[minmax(0,1.22fr)_minmax(0,1fr)] lg:gap-16">
        <div className="order-2 lg:order-1">
          <div className="relative isolate">
            <div
              aria-hidden="true"
              className="sheet sheet-old absolute inset-0 -z-10 translate-x-3 translate-y-4"
              style={{ '--tilt': '2.4deg' }}
            />
            <div
              aria-hidden="true"
              className="sheet sheet-old absolute inset-0 -z-20 -translate-x-2 translate-y-6"
              style={{ '--tilt': '-1.8deg' }}
            />

            <Sheet
              tilt={-0.5}
              lean={2.2}
              tape={['top-left', 'top-right']}
              className="px-6 pb-9 pt-10 sm:px-10 lg:px-14 lg:pt-12"
            >
              {/* Straddles the top edge and ends inside the sheet's top padding (2.5rem), so it never lands on the header row; right-20 keeps it clear of the corner tape. */}
              <PaperClip className="absolute -top-10 right-20 h-[4.4rem] w-[1.6rem] origin-[50%_22%] rotate-[8deg] animate-flutter drop-shadow-[1px_2px_1.5px_rgb(29_27_24/0.3)] [--flutter-from:6.4deg] [--flutter-to:9.6deg]" />
              <CoffeeRing className="pointer-events-none absolute -bottom-12 -left-10 size-44 rotate-12 mix-blend-multiply" />

              <header className="flex items-baseline justify-between gap-4 border-b border-ink/20 pb-3 text-[0.72rem] uppercase tracking-[0.16em] text-ink-soft sm:tracking-[0.24em]">
                <span className="min-w-0">Chapter 3 · Methods · draft 4</span>
                <span className="shrink-0">47</span>
              </header>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
                <p className="font-pen text-[1.9rem] leading-none text-red-pen" aria-live="polite">
                  {unsourced > 0 ? (
                    <>
                      unsourced claims:{' '}
                      <span key={unsourced} className="inline-block animate-tally">
                        {unsourced}
                      </span>
                    </>
                  ) : (
                    <span className="animate-tally inline-block text-blue-pen">every claim sourced</span>
                  )}
                </p>
                {unsourced > 0 && <p className="font-pen text-[1.6rem] leading-none text-blue-pen">press a red note</p>}
              </div>

              <div className="mt-6 space-y-7">
                {CLAIMS.map((claim, index) => (
                  <ClaimParagraph
                    key={claim.id}
                    claim={claim}
                    number={index + 1}
                    resolved={resolved.has(claim.id)}
                    onResolve={resolveByHand}
                  />
                ))}
              </div>

              <footer className="mt-9 border-t border-ink/40 pt-4">
                <ol aria-live="polite" className="space-y-2 text-[0.92rem] leading-snug">
                  {CLAIMS.map((claim, index) => (
                    <Footnote key={claim.id} claim={claim} number={index + 1} resolved={resolved.has(claim.id)} />
                  ))}
                </ol>
              </footer>
            </Sheet>
          </div>
        </div>

        <div className="relative order-1 lg:order-2 lg:pt-6">
          <SpiralMark className="absolute -right-2 -top-10 hidden size-16 text-blue-pen/70 lg:block" delay={350} />
          <h1
            id="hero-title"
            className="font-serif text-[clamp(2.5rem,5.3vw,4.7rem)] font-bold leading-[0.98] tracking-tight text-ink"
          >
            Give your{' '}
            <span className="relative inline-block">
              advisor
              <CircleMark
                className="pointer-events-none absolute -inset-x-7 -inset-y-4 h-[calc(100%+2rem)] w-[calc(100%+3.5rem)] text-red-pen"
                delay={250}
                stretch
              />
            </span>{' '}
            the <span className="marker">source</span> before they ask.
          </h1>
          <SquiggleMark className="mt-3 h-4 w-56 text-red-pen" delay={450} />

          <p className="mt-6 max-w-[34rem] text-[1.2rem] leading-[1.65] text-ink-soft">
            Connect your Zotero library to your AI assistant. It finds the paper, reads the record and the full text,
            and builds the citation, all from your own library, with nothing to export.
          </p>

          <div className="mt-9 max-w-[34rem]">
            <InterestForm variant="hero" />
          </div>

          <div className="relative mt-8 w-fit">
            <ArrowMark
              className="absolute -left-14 -top-8 hidden size-14 rotate-[-30deg] text-ink-soft/60 sm:block"
              delay={650}
            />
            <p
              className="sticky-note animate-bob w-fit px-9 py-3 text-[3.2rem] leading-[0.9]"
              style={{ '--tilt': '3deg' }}
            >
              Beta
            </p>
            <BurstMark className="absolute -right-8 -top-6 size-10 text-red-pen" delay={800} />
          </div>
        </div>
      </div>
    </section>
  );
}
