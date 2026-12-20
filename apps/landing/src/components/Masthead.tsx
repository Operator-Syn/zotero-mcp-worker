import { PRODUCT_NAME, SECTIONS, type SectionId } from '~/content/site';
import { useActiveSection } from '~/hooks/useActiveSection';

const SECTION_IDS: readonly SectionId[] = SECTIONS.map((section) => section.id);

/** The folder rail across the top: a wordmark, one manila tab per section, and the honest "not open yet". */
export function Masthead() {
  const active = useActiveSection(SECTION_IDS, 'draft');

  return (
    <header className="sticky top-0 z-50 border-b-2 border-manila-deep bg-desk-deep">
      <div className="mx-auto flex max-w-[88rem] items-end justify-between gap-4 px-5 pt-3 lg:px-10">
        <a href="#draft" className="flex items-center gap-2 pb-2 font-serif text-xl font-bold italic text-ink">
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

        <nav aria-label="Sections" className="hidden lg:block">
          <ul className="flex items-end gap-1">
            {SECTIONS.map((section) => (
              <li key={section.id}>
                <a
                  href={`#${section.id}`}
                  aria-current={active === section.id}
                  className="folder-tab inline-block no-underline"
                >
                  {section.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        {/* One line always. The row is only wide enough for nav and stamp together from 1280px, so the stamp steps aside between 1024 and 1279. */}
        <p className="stamp mb-4 whitespace-nowrap text-[0.7rem] text-red-pen lg:max-xl:hidden">Not open yet</p>
      </div>
    </header>
  );
}
