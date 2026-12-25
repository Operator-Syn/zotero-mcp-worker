import { CONTACT_EMAIL, PRODUCT_NAME } from '~/content/site';
import { MotionToggle } from './MotionToggle';

/**
 * The foot of the page.
 *
 * The bottom padding lives in `.colophon` (app.css), not here: it reserves the corner the floating donation button
 * stands in, from the same `--donate-inset` that button is placed with, so the motion switch is never laid under it.
 */
export function Colophon() {
  return (
    <footer className="colophon mx-auto max-w-[88rem] px-5 pt-4 lg:px-10">
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4 border-t-2 border-dashed border-ink/30 pt-6">
        <p className="text-[0.85rem] leading-relaxed text-ink-soft">{PRODUCT_NAME} is not affiliated with Zotero.</p>
        <nav aria-label="Support" className="text-[0.85rem] text-ink-soft">
          <a
            href={`mailto:${CONTACT_EMAIL}`}
            className="inline-flex min-h-11 items-center underline decoration-blue-pen decoration-2 underline-offset-4"
            aria-label={`Email support at ${CONTACT_EMAIL}`}
          >
            Email support: {CONTACT_EMAIL}
          </a>
        </nav>
        <MotionToggle />
      </div>
    </footer>
  );
}
