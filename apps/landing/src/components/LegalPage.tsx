import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import { CONTACT_EMAILS, COOKIES, LAST_UPDATED, OPERATOR_NAME } from '~/content/legal';
import { PRODUCT_NAME } from '~/content/site';
import { useActiveSection } from '~/hooks/useActiveSection';
import { useMotion } from '~/hooks/usePrefersReducedMotion';
import { readProgress } from '~/lib/contract';
import { MotionToggle } from './MotionToggle';
import { PaperStack } from './PaperStack';
import { Sheet } from './Sheet';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** `2026-12-20` as `20 December 2026`, with no locale and no clock, so the server and the browser print the same. */
export function longDate(iso: string): string {
  const [year, month, day] = iso.split('-').map(Number);
  const name = MONTHS[(month ?? 1) - 1];
  return `${day} ${name} ${year}`;
}

/** The two documents, as the two folder tabs on the rail and as each other's "next". */
const DOCUMENTS = [
  { href: '/privacy', tab: 'Privacy', name: 'privacy policy' },
  { href: '/terms', tab: 'Terms', name: 'terms of service' },
] as const;

export type LegalPath = (typeof DOCUMENTS)[number]['href'];

/** One section of a document. The contents rail and the page are both drawn from this list, so they cannot disagree. */
export interface LegalSectionSpec {
  readonly id: string;
  readonly title: string;
  readonly body: ReactNode;
}

/** The operator and the way to reach them, said the same way on both pages. */
export function WhoWeAre() {
  return (
    <p>
      {PRODUCT_NAME} is operated by {OPERATOR_NAME}. Write to{' '}
      {CONTACT_EMAILS.map((address, index) => (
        <span key={address}>
          {index > 0 && (index === CONTACT_EMAILS.length - 1 ? ' or ' : ', ')}
          <a href={`mailto:${address}`}>{address}</a>
        </span>
      ))}{' '}
      about anything on this page.
    </p>
  );
}

/** A sentence the reader must not miss: the highlighter pass, used once or twice a page and no more. */
export function Key({ children }: { readonly children: ReactNode }) {
  return <mark className="marker bg-transparent text-inherit">{children}</mark>;
}

/** A named part of a section, with its own short paragraph. Prose, not a bullet. */
export function Item({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div>
      <h3 className="font-serif text-[1.1rem] font-bold italic leading-snug text-ink">{title}</h3>
      <p className="mt-2">{children}</p>
    </div>
  );
}

/** The cookies the service sets: real data, so a ruled list earns its place here. */
export function CookieList() {
  return (
    <dl className="divide-y divide-dashed divide-ink/30 border-y border-dashed border-ink/30">
      {COOKIES.map((cookie) => (
        <div key={cookie.name} className="grid gap-1 py-3.5 sm:grid-cols-[11.5rem_minmax(0,1fr)] sm:gap-6">
          <dt>
            <code className="font-code text-[0.92rem] text-ink">{cookie.name}</code>
            <span className="block text-[0.9rem] text-ink-soft">{cookie.lifetime}</span>
          </dt>
          <dd>{cookie.purpose}</dd>
        </div>
      ))}
    </dl>
  );
}

interface LegalPageProps {
  readonly path: LegalPath;
  readonly title: string;
  readonly lede: string;
  readonly sections: readonly LegalSectionSpec[];
}

/** The folder rail: the wordmark, and one manila tab for each document. The open one stands taller. */
function Rail({ path }: { readonly path: LegalPath }) {
  return (
    <header className="sticky top-0 z-50 border-b-2 border-manila-deep bg-desk-deep">
      <div className="mx-auto flex max-w-[88rem] items-end justify-between gap-4 px-5 pt-3 lg:px-10">
        <a href="/" className="flex items-center gap-2 pb-2 font-serif text-xl font-bold italic text-ink no-underline">
          <svg viewBox="0 0 44 44" aria-hidden="true" focusable="false" className="size-7 text-red-pen">
            <path
              d="M5 36 L18 14 L31 36 M30 8 v12 M24 14 h12"
              fill="none"
              stroke="currentColor"
              strokeWidth="4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {PRODUCT_NAME}
        </a>
        <nav aria-label="Legal">
          <ul className="flex items-end gap-1">
            {DOCUMENTS.map((document) => (
              <li key={document.href}>
                <a
                  href={document.href}
                  aria-current={document.href === path ? 'page' : undefined}
                  className="folder-tab inline-block no-underline"
                >
                  {document.tab}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </header>
  );
}

/**
 * What is on this page, written on a scroll that hangs in the left margin from 1024px. The paper is this element; the
 * rollers, knobs and seal over its ends are drawn by the 3D scene from this element's rectangle (`data-contract-scroll`),
 * so the paper is clipped between them and nothing can run past a roller. It is pinned to the window, not stuck to the
 * page, so the drawing cannot lag the paper by a frame. Without the 3D it is still a sheet of paper with the contents.
 */
function Contents({ sections }: { readonly sections: readonly LegalSectionSpec[] }) {
  const ids = useMemo(() => sections.map((section) => section.id), [sections]);
  const first = ids[0] ?? '';
  const active = useActiveSection(ids, first);
  const list = useRef<HTMLUListElement>(null);
  const paper = useRef<HTMLElement>(null);
  const { reduced, ready } = useMotion();
  // The paper's grain, mottling and creases travel down as the reader goes down the page, so the whole body of the
  // scroll seems to be feeding from the top roller to the bottom one, not only the rollers changing size. The position is
  // `--read` (0 to 1) in the stylesheet. It follows the reader's scrolling and plays nothing of its own, but it is left
  // still when motion is off.
  useEffect(() => {
    const element = paper.current;
    if (!ready || reduced || element === null) return;
    let frame = 0;
    const apply = () => {
      frame = 0;
      const read = readProgress(window.scrollY, document.documentElement.scrollHeight, window.innerHeight);
      element.style.setProperty('--read', String(read));
    };
    const schedule = () => {
      if (frame === 0) frame = window.requestAnimationFrame(apply);
    };
    apply();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
  }, [ready, reduced]);
  // In a window too short for every title, the list scrolls inside the paper and keeps the section being read in view.
  useEffect(() => {
    const box = list.current;
    const link = box?.querySelector<HTMLElement>(`a[href="#${active}"]`);
    if (box === null || box === undefined || link === null || link === undefined) return;
    if (box.scrollHeight <= box.clientHeight) return;
    box.scrollTop = link.offsetTop - box.clientHeight / 2 + link.offsetHeight / 2;
  }, [active]);
  return (
    <>
      <div aria-hidden="true" className="hidden lg:block" />
      <nav
        ref={paper}
        aria-label="On this page"
        data-contract-scroll
        className="contents-scroll fixed top-[6.25rem] hidden h-[min(40rem,calc(100lvh-9rem))] w-[16rem] flex-col justify-center overflow-hidden lg:flex left-[calc(max(0px,(100vw-65rem)/2)+1.25rem)]"
      >
        <ul ref={list} className="relative overflow-y-auto px-6 py-2 font-serif text-[1rem] leading-snug">
          {sections.map((section) => (
            <li key={section.id}>
              <a
                href={`#${section.id}`}
                aria-current={active === section.id}
                className="block py-[0.4rem] text-ink no-underline decoration-blue-pen/70 decoration-2 underline-offset-[0.28em] hover:text-blue-pen hover:underline aria-[current=true]:text-blue-pen aria-[current=true]:underline aria-[current=true]:decoration-wavy"
              >
                {section.title}
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </>
  );
}

/**
 * One legal document on one sheet, with a way home and a way to the other document. No script is needed to read it.
 * The contents are written on a scroll in the margin; its rollers are drawn by the 3D scene (`src/three/contract.ts`)
 * and are a flourish, withheld exactly when the homepage's stack is. The paper and the links are always there.
 */
export function LegalPage({ path, title, lede, sections }: LegalPageProps) {
  const other = DOCUMENTS.find((document) => document.href !== path) ?? DOCUMENTS[0];
  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-[60] focus:bg-paper focus:px-4 focus:py-2"
      >
        Skip to the page
      </a>
      <PaperStack scene="contract" />
      <Rail path={path} />

      <main
        id="main"
        className="mx-auto max-w-[65rem] px-5 pb-10 pt-10 sm:pt-14 lg:grid lg:grid-cols-[16rem_minmax(0,1fr)] lg:gap-12"
      >
        <Contents sections={sections} />

        <article data-contract-anchor className="min-w-0">
          <Sheet tape={['top-left', 'top-right']} className="px-6 py-10 sm:px-12 sm:py-14">
            <header>
              <h1 className="font-serif text-[2.4rem] font-bold leading-[1.08] tracking-tight text-ink sm:text-5xl">
                {title}
              </h1>
              <p className="mt-3 w-fit -rotate-1 font-pen text-[1.7rem] leading-none text-blue-pen">
                Last updated {longDate(LAST_UPDATED)}
              </p>
              <p className="mt-7 text-[1.2rem] leading-[1.65] text-ink">{lede}</p>
            </header>

            <div className="mt-9">
              {sections.map((section) => (
                <section
                  key={section.id}
                  id={section.id}
                  aria-labelledby={`${section.id}-title`}
                  className="scroll-mt-24 border-t border-dashed border-ink/30 py-8"
                >
                  <h2 id={`${section.id}-title`} className="font-serif text-[1.65rem] font-bold leading-tight text-ink">
                    {section.title}
                  </h2>
                  <div className="mt-5 space-y-6 text-[1.0625rem] leading-[1.75] text-ink [&_a]:underline [&_a]:decoration-blue-pen [&_a]:decoration-2 [&_a]:underline-offset-4 hover:[&_a]:text-blue-pen">
                    {section.body}
                  </div>
                </section>
              ))}
            </div>
          </Sheet>

          <div className="mt-8 flex flex-wrap items-baseline justify-between gap-x-8 gap-y-3">
            <a
              href="/"
              className="inline-flex min-h-11 items-center text-[0.95rem] text-ink-soft underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-blue-pen"
            >
              Back to {PRODUCT_NAME}
            </a>
            <a
              href={other.href}
              className="inline-flex min-h-11 items-center font-pen text-[1.9rem] leading-none text-blue-pen underline decoration-2 underline-offset-[0.3em]"
            >
              Next, the {other.name}
            </a>
          </div>
        </article>
      </main>

      <footer className="mx-auto max-w-[88rem] px-5 pb-14 pt-4 lg:px-10">
        <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4 border-t-2 border-dashed border-ink/30 pt-6">
          <p className="text-[0.85rem] leading-relaxed text-ink-soft">{PRODUCT_NAME} is not affiliated with Zotero.</p>
          <MotionToggle />
        </div>
      </footer>
    </>
  );
}
