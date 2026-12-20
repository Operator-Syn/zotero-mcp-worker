import type { ReactNode } from 'react';
import { CONTACT_EMAILS, LAST_UPDATED, OPERATOR_NAME } from '~/content/legal';
import { PRODUCT_NAME } from '~/content/site';
import { MotionToggle } from './MotionToggle';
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

export function LegalSection({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="mt-9">
      <h2 className="font-serif text-xl font-bold text-ink sm:text-2xl">{title}</h2>
      <div className="mt-3 space-y-3 leading-relaxed text-ink-soft [&_a]:underline [&_li]:ml-5 [&_li]:list-disc [&_strong]:text-ink">
        {children}
      </div>
    </section>
  );
}

interface LegalPageProps {
  readonly title: string;
  readonly summary: string;
  readonly other: { readonly href: string; readonly label: string };
  readonly children: ReactNode;
}

/** One legal document on one sheet, with a way home and a way to the other document. No script is needed to read it. */
export function LegalPage({ title, summary, other, children }: LegalPageProps) {
  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-[60] focus:bg-paper focus:px-4 focus:py-2"
      >
        Skip to the page
      </a>
      <header className="border-b-2 border-manila-deep bg-desk-deep">
        <div className="mx-auto flex max-w-[88rem] items-center justify-between gap-4 px-5 py-3 lg:px-10">
          <a href="/" className="flex items-center gap-2 font-serif text-xl font-bold italic text-ink no-underline">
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
          <a href={other.href} className="text-[0.9rem] text-ink-soft underline">
            {other.label}
          </a>
        </div>
      </header>

      <main id="main" className="mx-auto max-w-3xl px-5 py-10 sm:py-14">
        <Sheet className="px-6 py-9 sm:px-10 sm:py-12">
          <h1 className="font-serif text-3xl font-bold text-ink sm:text-4xl">{title}</h1>
          <p className="mt-2 text-[0.85rem] text-ink-soft">Last updated {longDate(LAST_UPDATED)}</p>
          <p className="mt-5 leading-relaxed text-ink">{summary}</p>
          {children}
        </Sheet>
        <p className="mt-6 text-[0.9rem] text-ink-soft">
          <a href="/" className="underline">
            Back to {PRODUCT_NAME}
          </a>
        </p>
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
