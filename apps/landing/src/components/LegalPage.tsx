import { type ReactNode, useMemo } from 'react';
import { CONTACT_EMAILS, COOKIES, LAST_UPDATED, OPERATOR_NAME } from '~/content/legal';
import { PRODUCT_NAME } from '~/content/site';
import { useActiveSection } from '~/hooks/useActiveSection';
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
      <p className="mt-1">{children}</p>
    </div>
  );
}

/** The cookies the service sets: real data, so a ruled list earns its place here. */
export function CookieList() {
  return (
    <dl className="divide-y divide-dashed divide-ink/25 border-y border-dashed border-ink/25">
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

/** What is on this page, lettered in the margin, with the section being read marked. Beside the sheet from 1024px. */
function Contents({ sections }: { readonly sections: readonly LegalSectionSpec[] }) {
  const ids = useMemo(() => sections.map((section) => section.id), [sections]);
  const first = ids[0] ?? '';
  const active = useActiveSection(ids, first);
  return (
    <nav aria-label="On this page" className="hidden lg:sticky lg:top-24 lg:block lg:self-start">
      <ul className="space-y-2.5 font-pen text-[1.5rem] leading-tight">
        {sections.map((section) => (
          <li key={section.id}>
            <a
              href={`#${section.id}`}
              aria-current={active === section.id}
              className="text-ink no-underline decoration-blue-pen/70 decoration-2 underline-offset-[0.3em] hover:underline aria-[current=true]:text-blue-pen aria-[current=true]:underline aria-[current=true]:decoration-wavy"
            >
              {section.title}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * One legal document on one sheet, with a way home and a way to the other document. No script is needed to read it.
 * An unrolling contract stands in the margin behind it, driven by how far down the page the reader is (see
 * `src/three/contract.ts`). It is a flourish, never content, and withheld exactly when the homepage's stack is.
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
        className="mx-auto max-w-[62rem] px-5 pb-10 pt-10 sm:pt-14 lg:grid lg:grid-cols-[12.5rem_minmax(0,1fr)] lg:gap-14"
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
                  <div className="mt-4 space-y-4 text-[1.0625rem] leading-[1.75] text-ink [&_a]:underline [&_a]:decoration-blue-pen [&_a]:decoration-2 [&_a]:underline-offset-4 hover:[&_a]:text-blue-pen">
                    {section.body}
                  </div>
                </section>
              ))}
            </div>
          </Sheet>

          <div className="mt-8 flex flex-wrap items-baseline justify-between gap-x-8 gap-y-3">
            <a href="/" className="text-[0.95rem] text-ink-soft underline underline-offset-4">
              Back to {PRODUCT_NAME}
            </a>
            <a
              href={other.href}
              className="font-pen text-[1.9rem] leading-none text-blue-pen underline decoration-2 underline-offset-[0.3em]"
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
