/**
 * The decisions around the paper stack that are not about where a sheet goes (that is `stack.ts`): what the browser
 * says about itself, when the loop may stop, which states the marker can be in. Pure, so it is tested without a
 * browser; the component and the scene only read these.
 */
import { type Environment, POSE_KEYS, type Pose, type Withheld } from './stack';

/** Why the stack is not on screen: a reason `whyNot3d` gives, or a failure after it started. */
export type WithheldReason = Withheld | 'context-lost' | 'load-failed';

/** What `data-paper-stack` says. `pending` is also what the server and the first client render say. */
export type StackView =
  | { readonly status: 'pending' | 'loading' | 'running' | 'idle' }
  | { readonly status: 'withheld'; readonly reason: WithheldReason };

export const PENDING: StackView = { status: 'pending' };

export interface NavigatorHints {
  readonly saveData: boolean;
  readonly deviceMemoryGb: number | null;
  readonly cpuThreads: number | null;
}

function field(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) return undefined;
  return Reflect.get(source, key);
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * The non-standard parts of `navigator` (`connection.saveData`, `deviceMemory`) are typed `unknown` and narrowed here,
 * so a browser that does not have them, or has them wrong, reads as "does not say".
 */
export function readNavigatorHints(nav: unknown): NavigatorHints {
  return {
    saveData: field(field(nav, 'connection'), 'saveData') === true,
    deviceMemoryGb: positiveNumber(field(nav, 'deviceMemory')),
    cpuThreads: positiveNumber(field(nav, 'hardwareConcurrency')),
  };
}

export function environmentFrom(
  motionReduced: boolean,
  viewportWidth: number,
  hasWebGL2: boolean,
  hints: NavigatorHints,
): Environment {
  return { motionReduced, viewportWidth, hasWebGL2, ...hints };
}

/** `settled` from `stack.ts` without the per-call closure, so the frame loop allocates nothing. */
export function poseSettled(a: Pose, b: Pose, epsilon: number): boolean {
  for (let index = 0; index < POSE_KEYS.length; index += 1) {
    const key = POSE_KEYS[index];
    if (key !== undefined && Math.abs(a[key] - b[key]) > epsilon) return false;
  }
  return true;
}

/** The loop may stop when everything has settled and nothing has moved (pointer, scroll) for `quietMs`. */
export function shouldIdle(allSettled: boolean, now: number, lastMotionAt: number, quietMs: number): boolean {
  return allSettled && now - lastMotionAt >= quietMs;
}

export interface Timers {
  set(run: () => void, delayMs: number): number;
  clear(id: number): void;
}

export interface Trailing {
  /** Run after `delayMs` of quiet; a call before then restarts the wait. */
  call(): void;
  cancel(): void;
}

export function createTrailing(run: () => void, delayMs: number, timers: Timers): Trailing {
  let pending: number | null = null;
  const cancel = () => {
    if (pending === null) return;
    timers.clear(pending);
    pending = null;
  };
  return {
    call() {
      cancel();
      pending = timers.set(() => {
        pending = null;
        run();
      }, delayMs);
    },
    cancel,
  };
}
