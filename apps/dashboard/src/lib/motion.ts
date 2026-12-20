export type MotionChoice = 'on' | 'off';

export const MOTION_STORAGE_KEY = 'eisora-motion';

/** What was stored, or null when nothing valid was: a stale or hand-edited value counts as no choice. */
export function parseMotionChoice(raw: string | null): MotionChoice | null {
  return raw === 'on' || raw === 'off' ? raw : null;
}

/**
 * Whether the page should hold still. The visitor's own choice always wins. With no choice, motion is on, unless the
 * system itself asks for less: overriding that by default would be the one way to make the page unkind to someone
 * with a vestibular condition, so it is the one case where the default is off.
 *
 * The same rule as `apps/landing/src/lib/motion.ts`; `tests/jsdom/theme.test.ts` runs both over every input.
 */
export function isMotionReduced(choice: MotionChoice | null, systemAsksForLess: boolean): boolean {
  if (choice !== null) return choice === 'off';
  return systemAsksForLess;
}
