/**
 * The maths of the unrolling contract behind the privacy and terms pages: how far the reader is, how fat each roll is,
 * where the scroll sits beside the sheet, and the two springs that give it weight. Pure, no DOM and no three.js, so it
 * is tested without a browser; `src/three/contract.ts` only reads these. Lengths are world units, where one unit is
 * half the viewport's height (the camera in `src/three/` is set so that it is).
 *
 * The scroll is a real one with two spindles. Reading moves paper from the top roll to the bottom roll, so the top roll
 * thins and the bottom one fattens, and the paper wound on both together is always the same amount.
 */

/** A roll with nothing wound on it but the dowel and one turn of paper. */
export const CORE_RADIUS = 0.05;
/** A roll with the whole contract wound on it. */
export const FULL_RADIUS = 0.2;
/** How far down the page the reader must be for the contract to be tied shut. */
export const SEAL_AT = 0.97;
/** Below this much room beside the sheet, in pixels, the scroll tucks in behind the sheet and only its ends show. */
export const GUTTER_MIN_PX = 190;
/** How far each spindle sticks out past the paper, and the knob on its end, in world units. */
export const OVERHANG = 0.07;
export const KNOB = 0.045;
/** Pixels kept clear between the scroll and the edge of the window. */
export const EDGE_PX = 16;
/** The scene turns the scroll about its vertical axis, which brings one end nearer the camera and so makes it larger. */
export const TURN_SLACK = 1.3;
/** The scroll's top and bottom ends, in world units from the middle of the viewport. Kept inside the sticky header above and the footer below. */
export const Y_TOP = 0.6;
export const Y_BOTTOM = -0.6;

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
 * The radius of each roll. A roll's cross-section area is the paper wound on it plus the dowel, so the areas add up to
 * a constant: `top² + bottom² = 2·core² + (full² − core²)`. At 0 the bottom roll is bare and the top is full; at 1 they
 * have swapped.
 */
export function rolls(progress: number, core: number = CORE_RADIUS, full: number = FULL_RADIUS): Rolls {
  const read = clamp(progress, 0, 1);
  const wound = full * full - core * core;
  return { top: Math.sqrt(core * core + (1 - read) * wound), bottom: Math.sqrt(core * core + read * wound) };
}

export interface ViewFacts {
  readonly width: number;
  readonly height: number;
  /** The right edge of the sheet, in pixels from the left of the viewport. */
  readonly sheetRight: number;
}

export interface ContractLayout {
  /** The scroll's middle, in world units from the middle of the viewport. */
  readonly centreX: number;
  /** The width of the paper between the spindles, in world units. */
  readonly paperWidth: number;
  /** True when there is no room beside the sheet and the scroll lies partly behind it. */
  readonly tucked: boolean;
}

/**
 * Beside the sheet when there is room for it, behind the sheet's edge when there is not (a phone, a narrow window),
 * where the spindle ends and knobs still show past the paper's margin. Every part is kept inside the window: the right
 * end of the right knob never passes `width - EDGE_PX`, so a narrow gutter gets a narrower paper and not a clipped knob.
 */
export function layoutFor({ width, height, sheetRight }: ViewFacts): ContractLayout {
  const unit = Math.max(height, 1) / 2;
  const gutter = Math.max(0, width - sheetRight);
  const tucked = gutter < GUTTER_MIN_PX;
  const endsPx = (OVERHANG + KNOB) * unit * TURN_SLACK;
  const paperPx = clamp(gutter - 2 * EDGE_PX - 2 * endsPx, 90, 260);
  const wanted = tucked ? sheetRight - paperPx * 0.35 : sheetRight + gutter / 2;
  const farthest = width - EDGE_PX - paperPx / 2 - endsPx;
  const centrePx = Math.min(wanted, farthest);
  return { centreX: (centrePx - width / 2) / unit, paperWidth: paperPx / unit, tucked };
}

/** Where the wax seal wants to be: pressed on once the reader has reached the end, lifted again if they go back. */
export function sealGoal(progress: number): 0 | 1 {
  return progress >= SEAL_AT ? 1 : 0;
}

export interface Spring {
  readonly x: number;
  readonly v: number;
}

/**
 * One step of a damped spring toward `goal`. Semi-implicit Euler, stable up to the frame cap the scene uses. With
 * `damping` under `2·√stiffness` it overshoots and wobbles back, which is the point: the seal lands with a thump and
 * the paper billows and settles.
 */
export function stepSpring(state: Spring, goal: number, stiffness: number, damping: number, dt: number): Spring {
  const v = state.v + (stiffness * (goal - state.x) - damping * state.v) * dt;
  return { x: state.x + v * dt, v };
}

export function springSettled(state: Spring, goal: number, epsilon: number): boolean {
  return Math.abs(state.x - goal) < epsilon && Math.abs(state.v) < epsilon * 4;
}

/** The most the paper may bow toward the reader, in world units. */
export const MAX_BOW = 0.07;
/** World units of bow per pixel per second of scrolling. */
export const BOW_PER_PX_S = 0.00004;

/** How far the paper is pulled out of its plane by how fast the page is being scrolled. Fast down bows toward you. */
export function bowGoal(scrollSpeedPxPerS: number): number {
  if (!Number.isFinite(scrollSpeedPxPerS)) return 0;
  return clamp(scrollSpeedPxPerS * BOW_PER_PX_S, -MAX_BOW, MAX_BOW);
}
