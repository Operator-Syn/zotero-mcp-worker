import { PRODUCT_NAME } from '~/content/site';
import { MotionToggle } from './MotionToggle';

/** The foot of the page. */
export function Colophon() {
  return (
    <footer className="mx-auto max-w-[88rem] px-5 pb-14 pt-4 lg:px-10">
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4 border-t-2 border-dashed border-ink/30 pt-6">
        <p className="text-[0.85rem] leading-relaxed text-ink-soft">{PRODUCT_NAME} is not affiliated with Zotero.</p>
        <MotionToggle />
      </div>
    </footer>
  );
}
