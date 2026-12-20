import { LANDING_URL, PRODUCT_NAME } from '~/content/site';

/** The rail across the top: the wordmark, which leads back to the public page. */
export function Masthead() {
  return (
    <header className="border-b-2 border-manila-deep bg-desk-deep">
      <div className="mx-auto flex max-w-[88rem] items-end justify-between gap-4 px-5 pt-3 pb-2 lg:px-10">
        <a href={LANDING_URL} className="flex items-center gap-2 font-serif text-xl font-bold italic text-ink">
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
        <p className="font-pen text-[1.6rem] leading-none text-blue-pen">your Zotero connection</p>
      </div>
    </header>
  );
}
