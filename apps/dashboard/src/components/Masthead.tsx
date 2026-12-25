import { LANDING_URL, PRODUCT_NAME } from '~/content/site';

/**
 * The rail across the top: the wordmark, which leads back to the public page, and
 * whose account this is.
 *
 * The address is the point. Several people share a browser, and a page that shows
 * somebody's library without saying whose is a page where you can act on the wrong
 * account without noticing. It is the server's string, shown as sent, and when the
 * account carries no address the line is left out rather than invented.
 */
export function Masthead({ email = null }: { readonly email?: string | null }) {
  return (
    <header className="border-b-2 border-manila-deep bg-desk-deep">
      <div className="mx-auto flex max-w-[88rem] items-end justify-between gap-4 px-5 pt-3 pb-2 lg:px-10">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-[60] focus:bg-paper focus:px-4 focus:py-2"
        >
          Skip to the page
        </a>
        <a
          href={LANDING_URL}
          className="-my-2 flex py-2 items-center gap-2 font-serif text-xl font-bold italic text-ink"
        >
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
        <div className="flex min-w-0 flex-wrap items-baseline justify-end gap-x-3 gap-y-1">
          <p className="font-pen text-[1.6rem] leading-none text-blue-pen">your Zotero connection</p>
          {email !== null && (
            // One row, and two faces on purpose: the phrase is ours and stays in the
            // hand, while the address is the visitor's data and someone has to read it
            // letter by letter, so it is set in the serif at a size that survives a
            // glance. Under the label it was neither.
            <p className="min-w-0 border-l border-ink/30 pl-3 leading-none">
              <span className="font-pen text-[1.2rem] text-ink-soft">signed in as</span>{' '}
              <span className="wrap-anywhere font-serif text-[1rem] text-ink">{email}</span>
            </p>
          )}
        </div>
      </div>
    </header>
  );
}
