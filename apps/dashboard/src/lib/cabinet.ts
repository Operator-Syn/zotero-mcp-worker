/**
 * The filing cabinet drawn above the drawers of the connected view, as numbers. Nothing here touches three.js or the DOM,
 * so all of it is tested without a browser or a GPU, and the scene only reads these numbers and applies them.
 *
 * The shape is modelled in Sculta (`src/three/cabinet.sculta`) and these constants are that file's scalars, kept equal by
 * `tests/jsdom/cabinetSource.test.ts`. To change the shape: edit the source, look at it, then change the number here.
 *
 * Scene units are not metres. The scene is built Y-up with the front toward the camera; Sculta is Z-up with the front at
 * negative Y, so a Sculta point (x, y, z) is the scene's (x, z, -y).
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
  labelW: 0.62,
  labelH: 0.22,
  labelT: 0.02,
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
};

/** The drawers of the page, left to right on the cabinet, in the order the page lists them. */
export const DRAWER_IDS = ['usage', 'tokens', 'next', 'grants', 'libraries'] as const;
export type DrawerId = (typeof DRAWER_IDS)[number];

/** Derived exactly as the source derives them (`pitch`, `body_w`, `body_h`, `body_d`, `x0`). */
export const PITCH = CABINET.drawerW + CABINET.gap;
export const BODY_W = CABINET.count * CABINET.drawerW + (CABINET.count + 1) * CABINET.gap;
export const BODY_H = CABINET.drawerH + 2 * CABINET.gap;
export const BODY_D = CABINET.drawerD + CABINET.frontT;
export const X0 = (-(CABINET.count - 1) * PITCH) / 2;

/** Where drawer `index` sits across the cabinet. */
export function slotX(index: number): number {
  return X0 + index * PITCH;
}

/** How far a hovered, shut drawer leans out: enough to say "this one", far less than opening it. */
export const HOVER_LIFT = 0.06;

/** How far out a drawer should be: all the way when its page drawer is open, a nudge when pointed at, else flush. */
export function pullTarget(open: boolean, hovered: boolean): number {
  if (open) return CABINET.pull;
  return hovered ? HOVER_LIFT : 0;
}

/**
 * One frame of an exponential approach. `tau` is the time to close about two thirds of the gap, so a drawer is within a
 * hair of where it is going after about four times that. Frame-rate independent, which a fixed fraction per frame is not.
 */
export function approach(current: number, target: number, dtSeconds: number, tau: number): number {
  if (!(dtSeconds > 0) || !(tau > 0)) return target;
  return target + (current - target) * Math.exp(-dtSeconds / tau);
}

/** The easing constant of a drawer: about 240 ms to settle, the page's own base duration. */
export const DRAWER_TAU = 0.06;

/** Close enough to stop drawing frames. */
export function settled(current: number, target: number): boolean {
  return Math.abs(current - target) < 0.0015;
}

/** The camera distance at which `span` scene units fill the view's width, for a vertical field of view in degrees. */
export function fitDistance(aspect: number, fovDegrees: number, span: number): number {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const half = Math.tan((fovDegrees * Math.PI) / 360);
  return span / 2 / (half * safeAspect);
}

/** Below this many CSS pixels of width the strip would be five slivers, so the page is the plain page. */
export const MIN_WIDTH = 640;

export type Withheld = 'reduced-motion' | 'no-webgl2' | 'narrow' | 'load-failed' | 'context-lost';

export interface Environment {
  readonly reduced: boolean;
  readonly hasWebGL2: boolean;
  readonly width: number;
}

/** Why the cabinet is not drawn, or null when it is. The first reason that applies wins. */
export function whyNoCabinet(env: Environment): Withheld | null {
  if (env.reduced) return 'reduced-motion';
  if (!env.hasWebGL2) return 'no-webgl2';
  if (env.width < MIN_WIDTH) return 'narrow';
  return null;
}

/** What a card may say: short enough to be read at the size a card is drawn, and never empty. */
export function cardText(raw: string | null | undefined): string {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (text === '') return '·';
  return text.length > 8 ? `${text.slice(0, 7)}…` : text;
}
