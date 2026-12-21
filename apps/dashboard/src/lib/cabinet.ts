/**
 * The filing cabinet stood in the left gutter of the connected view, as numbers. Nothing here touches three.js or the DOM,
 * so all of it is tested without a browser or a GPU, and the scene only reads these numbers and applies them.
 *
 * The shape is modelled in Sculta (`src/three/cabinet.sculta`) and the constants in `CABINET` are that file's scalars, kept
 * equal by `tests/jsdom/cabinetSource.test.ts`. To change the shape: edit the source, look at it, then change the number
 * here. Everything below `CABINET` is how the cabinet moves, which Sculta does not model, so it lives only here.
 *
 * Scene units are not metres. The scene is built Y-up with the front toward the camera; Sculta is Z-up with the front at
 * negative Y, so a Sculta point (x, y, z) is the scene's (x, z, -y). The drawers are stacked along Y, first at the top.
 */

export const CABINET = {
  count: 5,
  drawerW: 1.0,
  drawerH: 0.6,
  drawerD: 0.9,
  frontT: 0.06,
  gap: 0.06,
  wall: 0.04,
  pull: 0.5,
  handleW: 0.4,
  handleR: 0.022,
  bevelR: 0.03,
  labelW: 0.8,
  labelH: 0.3,
  labelT: 0.02,
  flagMax: 6,
  flagW: 0.12,
  flagH: 0.07,
  flagT: 0.014,
  flagGap: 0.03,
} as const;

/** Each constant's name in the Sculta source, which is what the binding test looks up. */
export const SOURCE_NAMES: Readonly<Record<keyof typeof CABINET, string>> = {
  count: 'count',
  drawerW: 'drawer_w',
  drawerH: 'drawer_h',
  drawerD: 'drawer_d',
  frontT: 'front_t',
  gap: 'gap',
  wall: 'wall',
  pull: 'pull',
  handleW: 'handle_w',
  handleR: 'handle_r',
  bevelR: 'bevel_r',
  labelW: 'label_w',
  labelH: 'label_h',
  labelT: 'label_t',
  flagMax: 'flag_max',
  flagW: 'flag_w',
  flagH: 'flag_h',
  flagT: 'flag_t',
  flagGap: 'flag_gap',
};

/** The drawers of the page, top to bottom on the cabinet, in the order the page lists them. */
export const DRAWER_IDS = ['usage', 'tokens', 'next', 'grants', 'libraries'] as const;

/** Which page drawer wears the wax seal when a donation has doubled the allowance: the first, which is the allowance. */
export const ALLOWANCE_SLOT = DRAWER_IDS.indexOf('usage');
export type DrawerId = (typeof DRAWER_IDS)[number];

/** Derived exactly as the source derives them (`pitch`, `body_w`, `body_h`, `body_d`, `z0`, `flag_pitch`). */
export const PITCH = CABINET.drawerH + CABINET.gap;
export const BODY_W = CABINET.drawerW + 2 * CABINET.gap;
export const BODY_H = CABINET.count * CABINET.drawerH + (CABINET.count + 1) * CABINET.gap;
export const BODY_D = CABINET.drawerD + CABINET.frontT;
export const Y0 = ((CABINET.count - 1) * PITCH) / 2;
export const FLAG_PITCH = CABINET.flagW + CABINET.flagGap;

/** Where drawer `index` sits down the cabinet: the first at the top. */
export function slotY(index: number): number {
  return Y0 - index * PITCH;
}

/** Where flag `j` sits across a drawer's front, centred. */
export function flagX(j: number): number {
  return (j - (CABINET.flagMax - 1) / 2) * FLAG_PITCH;
}

/* ---------- motion ---------- */

/**
 * The one spring. A drawer, a flag and the cabinet's lean all use it, so the whole cabinet moves with one character: a
 * small overshoot and a settle in about half a second. Damping ratio `c / (2 * sqrt(k))` is about 0.57.
 */
export const SPRING = { k: 200, c: 16 } as const;

export interface Spring {
  x: number;
  v: number;
}

/**
 * One frame of a damped spring toward `target`, integrated in fixed substeps (semi-implicit Euler), so the result does not
 * depend on the frame rate beyond rounding. A step that is zero, negative or not a number does nothing (the loop below
 * never runs), and one longer than a tenth of a second counts as a tenth, so a tab that sat in the background does a bounded
 * amount of work when it wakes. Mutates and returns `state`.
 */
export function stepSpring(state: Spring, target: number, dtSeconds: number, spring = SPRING): Spring {
  const sub = 1 / 240;
  let left = Math.min(dtSeconds, 0.1);
  while (left > 1e-9) {
    const h = Math.min(sub, left);
    state.v += (spring.k * (target - state.x) - spring.c * state.v) * h;
    state.x += state.v * h;
    left -= h;
  }
  return state;
}

/** Close enough, and slow enough, to stop drawing frames. */
export function springSettled(state: Spring, target: number): boolean {
  return Math.abs(state.x - target) < 0.0015 && Math.abs(state.v) < 0.015;
}

/** How far a hovered, shut drawer leans out: enough to say "this one", far less than opening it. */
export const HOVER_LIFT = 0.07;
/** How far a drawer is pushed in while it is pressed, whatever it was doing. */
export const PRESS_DEPTH = -0.06;

/** How far out a drawer should be. A press beats everything; then open; then a pointed-at nudge; else flush. */
export function pullTarget(state: {
  readonly open: boolean;
  readonly hovered: boolean;
  readonly pressed: boolean;
}): number {
  if (state.pressed) return PRESS_DEPTH;
  if (state.open) return CABINET.pull;
  return state.hovered ? HOVER_LIFT : 0;
}

/**
 * On first show every drawer starts out this fraction of its full pull and closes, one after another from the top, with the
 * spring's small overshoot. (A slide in from the side would pass through the carcass.) Seconds between one and the next:
 */
export const INTRO_STAGGER = 0.07;
export const INTRO_OUT = 0.9;

/**
 * A flag stands up once its drawer has come out far enough to clear the carcass, the first flag early and each later one
 * a little farther on, so the row rises in sequence as the drawer slides and sinks in reverse as it goes back. Returned as
 * a pull distance in scene units.
 */
export function flagThreshold(j: number): number {
  return (0.2 + 0.1 * clamp(j, 0, CABINET.flagMax - 1)) * CABINET.pull;
}

/** The yaw the cabinet rests at, turned toward the sheet beside it (radians). */
export const REST_YAW = 0.5;
/** The most the pointer turns it either way, and tips it up or down. */
export const LEAN_YAW = 0.16;
export const LEAN_PITCH = 0.09;
/** Distance, in CSS pixels, over which the pointer's offset from the cabinet counts for the full lean. */
export const LEAN_REACH = 420;

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * The lean for a pointer at (`dx`, `dy`) CSS pixels from the cabinet's centre, as radians of yaw and pitch added to the
 * rest pose. Toward the pointer: right of centre turns the front rightward, below centre tips it downward. Non-finite
 * input (a pointer that has never moved) leans nothing.
 */
export function leanFor(dx: number, dy: number): { readonly yaw: number; readonly pitch: number } {
  const nx = Number.isFinite(dx) ? clamp(dx / LEAN_REACH, -1, 1) : 0;
  const ny = Number.isFinite(dy) ? clamp(dy / LEAN_REACH, -1, 1) : 0;
  return { yaw: nx * LEAN_YAW, pitch: ny * LEAN_PITCH };
}

/* ---------- framing ---------- */

/**
 * How much room the cabinet needs on screen at yaw `yaw`, in scene units: the width of its turned body plus a fully
 * pulled drawer, and its height. The camera is fitted to this, so a drawer pulled out at the widest lean is never cut off.
 */
export function frameExtent(yaw: number): { readonly width: number; readonly height: number } {
  const turn = Math.abs(yaw);
  const reach = BODY_D / 2 + CABINET.pull;
  return {
    width: BODY_W * Math.cos(turn) + (BODY_D + CABINET.pull) * Math.sin(turn) + 0.3,
    height: BODY_H + 0.3 + reach * Math.sin(LEAN_PITCH),
  };
}

/** The camera distance at which `extent` fits a view of this aspect, for a vertical field of view in degrees. */
export function fitDistance(
  aspect: number,
  fovDegrees: number,
  extent: { readonly width: number; readonly height: number },
): number {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const half = Math.tan((fovDegrees * Math.PI) / 360);
  return Math.max(extent.height / 2 / half, extent.width / 2 / (half * safeAspect));
}

/* ---------- when it is drawn ---------- */

/**
 * How long after a drawer is opened the page has certainly finished growing, in milliseconds: the drawer opens over
 * `--dur-base` (420ms) and this leaves a margin of two hundred. A click on the cabinet scrolls again then if the drawer's own
 * transition has not already said so, because a scroll worked out before the page grew stops short for a drawer near the foot.
 */
export const OPEN_SETTLE_MS = 640;

/**
 * The gutter the cabinet stands in must be this wide, in CSS pixels of window width: the sheet's 44rem column is centred,
 * and the cabinet needs about 11rem on its side of it. `app.css` shows the box from the same width (held by a test).
 */
export const MIN_WIDTH = 1104;
/** A window shorter than this would make the column too small to read. */
export const MIN_HEIGHT = 512;

export type Withheld = 'reduced-motion' | 'no-webgl2' | 'narrow' | 'short' | 'load-failed' | 'context-lost';

export interface Environment {
  readonly reduced: boolean;
  readonly hasWebGL2: boolean;
  readonly width: number;
  readonly height: number;
}

/** Why the cabinet is not drawn, or null when it is. The first reason that applies wins. */
export function whyNoCabinet(env: Environment): Withheld | null {
  if (env.reduced) return 'reduced-motion';
  if (!env.hasWebGL2) return 'no-webgl2';
  if (env.width < MIN_WIDTH) return 'narrow';
  if (env.height < MIN_HEIGHT) return 'short';
  return null;
}

/* ---------- what is written on a card ---------- */

/** What a card may say: short enough to be read at the size a card is drawn, and never empty. */
export function cardText(raw: string | null | undefined, max = 8): string {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (text === '') return '·';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** How many flags a drawer shows: what it holds, never more than a front has room for, never a fraction. */
export function flagCount(raw: string | null | undefined): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return clamp(Math.floor(n), 0, CABINET.flagMax);
}
