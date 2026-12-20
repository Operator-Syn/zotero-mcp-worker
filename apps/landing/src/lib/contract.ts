/**
 * The maths of the contents scroll on the privacy and terms pages. The paper is real HTML (the contents links are
 * written on it); the 3D scene draws only the two wooden rollers, their knobs and the wax seal over its ends. So every
 * length here is in screen pixels, read from the paper's own rectangle, and the scene converts once, at the end. Pure,
 * no DOM and no three.js, so it is tested without a browser.
 *
 * Reading moves paper from the top roller to the bottom one: the top thins, the bottom fattens, and the paper wound on
 * both together is always the same amount.
 */

/** A roller with nothing wound on it but the dowel and one turn of paper, in pixels. */
export const CORE_RADIUS = 11;
/** A roller with the whole contract wound on it, in pixels. */
export const FULL_RADIUS = 28;
/** The paper stops this far short of each roller's centre line, so the fattest roller never covers a link. */
export const CLEARANCE_PX = FULL_RADIUS + 8;
/** How far each dowel sticks out past the paper, and the radius of the ball of the finial on its end, in pixels. */
export const OVERHANG_PX = 3;
export const KNOB_PX = 7.5;
/** How far down the page the reader must be for the contract to be tied shut. */
export const SEAL_AT = 0.97;
/**
 * Once tied, the seal holds until the reader is this far up the page. Without the gap a reader hovering at the foot
 * crossed the threshold again and again and the seal flickered on and off (`tipped` below).
 */
export const SEAL_HOLDS_TO = 0.85;
/**
 * The turned finial on each spindle end, as (radius, distance along the spindle) in units of the ball's radius. Its source
 * is `assets/sculta/finial.sculta`, and `tests/contract.test.ts` fails if the two disagree.
 */
export const FINIAL_PROFILE: readonly (readonly [number, number])[] = [
  [0.42, 0],
  [0.42, 0.18],
  [0.62, 0.26],
  [0.74, 0.46],
  [0.62, 0.66],
  [0.4, 0.76],
  [0.44, 0.88],
  [0.8, 1.06],
  [1.0, 1.36],
  [0.94, 1.66],
  [0.66, 1.92],
  [0.28, 2.04],
  [0, 2.08],
];
/** A scroll narrower than this is not drawn: there is no room for it and the page is the plain page. */
export const MIN_WIDTH_PX = 120;

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/** How far through the page the reader is, 0 at the top and 1 at the foot. A page that does not scroll is at 0. */
export function readProgress(scrollY: number, scrollHeight: number, innerHeight: number): number {
  const room = scrollHeight - innerHeight;
  if (!Number.isFinite(scrollY) || !Number.isFinite(room) || room <= 0) return 0;
  return clamp(scrollY / room, 0, 1);
}

export interface Rolls {
  readonly top: number;
  readonly bottom: number;
}

/**
 * The radius of each roller. A roller's cross-section area is the paper wound on it plus the dowel, so the areas add up
 * to a constant: `top² + bottom² = 2·core² + (full² − core²)`. At 0 the bottom roller is bare and the top is full; at 1
 * they have swapped.
 */
export function rolls(progress: number, core: number = CORE_RADIUS, full: number = FULL_RADIUS): Rolls {
  const read = clamp(progress, 0, 1);
  const wound = full * full - core * core;
  return { top: Math.sqrt(core * core + (1 - read) * wound), bottom: Math.sqrt(core * core + read * wound) };
}

export interface PaperRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface ViewSize {
  readonly width: number;
  readonly height: number;
}

export interface WorldFrame {
  /** World units per pixel. The camera is set so that the viewport's height is two units at the paper's plane. */
  readonly perPx: number;
  /** The paper's middle, left to right, and its top and bottom edges, in world units from the middle of the viewport. */
  readonly centreX: number;
  readonly topY: number;
  readonly bottomY: number;
}

/** The paper's rectangle (from `getBoundingClientRect`) in the scene's units, or null when it is too narrow to draw. */
export function toWorld(rect: PaperRect, view: ViewSize): WorldFrame | null {
  if (!(rect.width >= MIN_WIDTH_PX) || !(rect.height > 0) || !(view.height > 0)) return null;
  const perPx = 2 / view.height;
  return {
    perPx,
    centreX: (rect.left + rect.width / 2 - view.width / 2) * perPx,
    topY: (view.height / 2 - rect.top) * perPx,
    bottomY: (view.height / 2 - rect.top - rect.height) * perPx,
  };
}

/** Where the wax seal wants to be: pressed on once the reader has reached the end, lifted again well above it. */
export function sealGoal(progress: number): 0 | 1 {
  return progress >= SEAL_AT ? 1 : 0;
}

/**
 * Whether the contract is tied shut, given whether it was tied before. It ties at `SEAL_AT` and stays tied until the
 * reader is back above `SEAL_HOLDS_TO`, so a small movement at the foot of the page cannot flicker it.
 */
export function tipped(wasTied: boolean, progress: number): boolean {
  return wasTied ? progress > SEAL_HOLDS_TO : progress >= SEAL_AT;
}

export interface Spring {
  readonly x: number;
  readonly v: number;
}

/**
 * One step of a damped spring toward `goal`. Semi-implicit Euler, stable up to the frame cap the scene uses. With
 * `damping` under `2·√stiffness` it overshoots and wobbles back, which is the point: the seal lands with a thump.
 */
export function stepSpring(state: Spring, goal: number, stiffness: number, damping: number, dt: number): Spring {
  const v = state.v + (stiffness * (goal - state.x) - damping * state.v) * dt;
  return { x: state.x + v * dt, v };
}

export function springSettled(state: Spring, goal: number, epsilon: number): boolean {
  return Math.abs(state.x - goal) < epsilon && Math.abs(state.v) < epsilon * 4;
}
