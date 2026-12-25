import { setMotionChoice, useMotion } from '~/hooks/usePrefersReducedMotion';

/** The accessibility switch for the page's motion. Motion is on unless the visitor or their system says otherwise. */
export function MotionToggle() {
  const { reduced, choice, systemAsksForLess } = useMotion();
  const following = choice === null && systemAsksForLess;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <button
        type="button"
        role="switch"
        aria-checked={!reduced}
        onClick={() => setMotionChoice(reduced ? 'on' : 'off')}
        className="inline-flex min-h-11 items-center gap-2 font-serif text-[0.85rem] text-ink underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-blue-pen"
      >
        <span
          aria-hidden="true"
          className={`relative inline-block h-4 w-8 rounded-full border-2 border-ink transition-colors duration-(--dur-tick) ${reduced ? 'bg-paper-old' : 'bg-blue-pen'}`}
        >
          <span
            className={`absolute top-px size-2.5 rounded-full border border-ink bg-paper transition-all duration-(--dur-tick) ${reduced ? 'left-px' : 'left-[1.1rem]'}`}
          />
        </span>
        Motion {reduced ? 'off' : 'on'}
      </button>
      {following && <span className="text-[0.8rem] text-ink-soft">following your system setting</span>}
    </div>
  );
}
