import { useEffect, useSyncExternalStore } from 'react';
import { isMotionReduced, MOTION_STORAGE_KEY, type MotionChoice, parseMotionChoice } from '~/lib/motion';

const QUERY = '(prefers-reduced-motion: reduce)';
const CHANGED = 'eisora-motion-changed';

function subscribeSystem(onChange: () => void): () => void {
  const list = window.matchMedia(QUERY);
  list.addEventListener('change', onChange);
  return () => list.removeEventListener('change', onChange);
}

function subscribeChoice(onChange: () => void): () => void {
  window.addEventListener('storage', onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

/** Nothing to subscribe to: `ready` flips once, when the client takes over from the hydration render. */
function subscribeNever(): () => void {
  return () => {};
}

function readChoice(): MotionChoice | null {
  try {
    return parseMotionChoice(window.localStorage.getItem(MOTION_STORAGE_KEY));
  } catch {
    // Storage can be blocked (private modes, strict settings). No stored choice then, and the choice still works for the session below.
    return sessionChoice;
  }
}

/** Held for the session when storage refuses the write, so the toggle still does something. */
let sessionChoice: MotionChoice | null = null;

export function setMotionChoice(choice: MotionChoice): void {
  sessionChoice = choice;
  try {
    window.localStorage.setItem(MOTION_STORAGE_KEY, choice);
  } catch {
    // Kept in sessionChoice.
  }
  window.dispatchEvent(new Event(CHANGED));
}

export interface Motion {
  /** True when the page should hold still: the visitor's choice, or else the system's request. */
  readonly reduced: boolean;
  readonly choice: MotionChoice | null;
  readonly systemAsksForLess: boolean;
  /**
   * False for the server render and the hydrating client render, which assume the defaults so that hydration agrees,
   * true once the real values above are in. Anything that spends something on the answer (a download, a canvas) waits
   * for it: acting on the defaults starts work for a visitor who turned motion off.
   */
  readonly ready: boolean;
}

/**
 * The page's motion state. The server render assumes motion is on with no stored choice, and so does the first
 * client render, so hydration agrees; the real values arrive right after.
 *
 * It also mirrors a stored choice onto `<html data-motion>` once mounted, which is what the stylesheet keys on. It
 * is set after hydration, never before, and with no choice the attribute is absent and the system setting decides.
 */
export function useMotion(): Motion {
  const choice = useSyncExternalStore(subscribeChoice, readChoice, () => null);
  const systemAsksForLess = useSyncExternalStore(
    subscribeSystem,
    () => window.matchMedia(QUERY).matches,
    () => false,
  );

  const ready = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );

  useEffect(() => {
    const root = document.documentElement;
    if (choice === null) delete root.dataset.motion;
    else root.dataset.motion = choice;
  }, [choice]);

  return { reduced: isMotionReduced(choice, systemAsksForLess), choice, systemAsksForLess, ready };
}

/** True when the page should hold still, for whatever reason. */
export function usePrefersReducedMotion(): boolean {
  return useMotion().reduced;
}
