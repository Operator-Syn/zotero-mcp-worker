import { CONTACT_EMAILS } from '~/content/legal';
import { PRODUCT_NAME } from '~/content/site';
import { MotionToggle } from './MotionToggle';
import { ArrowMark, BurstMark, SquiggleMark, TickMark } from './marks';
import { Reveal } from './Reveal';
import { Sheet } from './Sheet';
import { SignInLink } from './SignInLink';

const FACTS = [
  'The service is open to anyone with a Google account and a Zotero key.',
  'There is no charge for using it.',
  'It is unofficial: not affiliated with, or endorsed by, Zotero.',
  'Every author, title, key and library on this page is invented.',
] as const;

/** The close: the sign-in link, and the plain facts a visitor should know before starting. */
export function Submit() {
  return (
    <section
      id="submit"
      data-beat
      aria-labelledby="submit-title"
      className="relative mx-auto max-w-[88rem] px-5 py-16 lg:px-10 lg:py-24"
    >
      <Reveal>
        <Sheet
          tilt={-0.6}
          tone="ruled"
          tape={['top-left', 'bottom-right']}
          className="px-6 pb-12 pt-12 sm:px-10 lg:px-16"
        >
          <BurstMark className="absolute right-10 top-8 hidden size-14 text-red-pen md:block" delay={220} />
          <div className="grid gap-12 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)] lg:gap-16">
            <div>
              <h2
                id="submit-title"
                className="font-serif text-[clamp(2.2rem,4.8vw,4.2rem)] font-bold leading-[1.02] tracking-tight"
              >
                Start with your library.
              </h2>
              <SquiggleMark className="mt-3 h-4 w-44 text-red-pen" />
              <p className="mt-6 max-w-xl text-[1.15rem] text-ink-soft">
                If you write a thesis out of a Zotero library and you would rather your assistant read it than have you
                paste from it, sign in with Google and begin there.
              </p>
              <div className="relative mt-12 max-w-xl">
                <p
                  aria-hidden="true"
                  className="absolute top-[4.25rem] left-[21.25rem] hidden -rotate-3 font-pen text-[2rem] leading-none text-red-pen sm:block lg:hidden xl:block"
                >
                  start here
                </p>
                <ArrowMark
                  className="pointer-events-none absolute top-[3.7rem] left-[16.5rem] hidden h-[2.4rem] w-[4.5rem] -scale-y-100 text-red-pen/80 sm:block lg:hidden xl:block"
                  delay={160}
                />
                <SignInLink variant="closing" />
              </div>
            </div>

            <div>
              <h3 className="font-pen text-[2.2rem] leading-none text-blue-pen">before you do</h3>
              <ul className="mt-5 space-y-4">
                {FACTS.map((fact, index) => (
                  <li key={fact} className="flex items-start gap-3">
                    <TickMark className="mt-1 size-7 shrink-0 text-blue-pen" delay={index * 120} />
                    <p className="text-[1.05rem] text-ink">{fact}</p>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </Sheet>
      </Reveal>
    </section>
  );
}

/** The foot of the last page. */
export function Colophon() {
  return (
    <footer className="mx-auto max-w-[88rem] px-5 pb-14 pt-4 lg:px-10">
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4 border-t-2 border-dashed border-ink/30 pt-6">
        <p className="text-[0.85rem] leading-relaxed text-ink-soft">
          {PRODUCT_NAME} is not affiliated with Zotero. Every library, reference and item in the demos is made up.
        </p>
        <nav aria-label="Legal" className="flex flex-wrap gap-x-5 text-[0.85rem] text-ink-soft">
          <a
            href={`mailto:${CONTACT_EMAILS[0]}`}
            className="inline-flex min-h-11 items-center underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-blue-pen"
            aria-label={`Email support at ${CONTACT_EMAILS[0]}`}
          >
            Email support: {CONTACT_EMAILS[0]}
          </a>
          <a
            href="/privacy"
            className="inline-flex min-h-11 items-center underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-blue-pen"
          >
            Privacy
          </a>
          <a
            href="/terms"
            className="inline-flex min-h-11 items-center underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-blue-pen"
          >
            Terms
          </a>
        </nav>
        <MotionToggle />
      </div>
    </footer>
  );
}
