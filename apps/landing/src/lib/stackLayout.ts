/**
 * The paper stack's layout as a function of the viewport's aspect, and the decisions about when the viewport has really
 * changed. `sheetPose` places sheets as fractions of the half-width, so on a portrait phone (aspect about 0.46) the
 * desktop layout puts each sheet, wider than the screen, behind the content. A phone gets its own layout: smaller
 * sheets, pushed to the edges and tilted, so a corner and an edge of each show in the gutters and the gaps. Between
 * the phone and the desktop the two blend by aspect, so no width has a jump. Pure: no DOM, no three.js.
 */
import { DEFAULT_LAYOUT, type Layout, pixelRatioFor } from './stack';

/** The sheet scale on a desktop: sheets are drawn a little larger than the page's own. */
export const DESKTOP_SHEET_SCALE = 1.05;

/** At or below this aspect the layout is the phone one; at or above `DESKTOP_ASPECT` it is the desktop one. */
export const PHONE_ASPECT = 0.5;
export const DESKTOP_ASPECT = 1.33;

export const PHONE_SHEET_SCALE = 0.5;

/**
 * The layout a portrait phone gets. Every field has the same meaning as in `DEFAULT_LAYOUT`.
 *
 * `drift` is the desktop's: a read sheet has to clear the sheet two places behind it on the same side before their
 * depths swap, on a phone as much as on a desktop. At `0.5` the replay in `tests/stackCrossing.test.ts` finds crossings
 * at the phone aspects when it steps at 0.025 (twenty windows over five aspects), and none at 0.05.
 */
export const PHONE_LAYOUT: Layout = {
  xFocus: 1.2,
  pull: 0.1,
  drift: 1.5,
  lift: 0.3,
  yAhead: 0.06,
  depthAhead: 0.5,
  depthPast: 0.65,
  restTilt: 0.28,
  spin: 0.35,
  settleTilt: 0.05,
  yaw: 0.1,
  bend: 0.9,
  maxDistance: 6,
};

export interface StackLayout {
  readonly layout: Layout;
  /** Uniform scale of every sheet. */
  readonly scale: number;
}

const FALLBACK_ASPECT = 1.6;

function mix(phone: number, desktop: number, t: number): number {
  return phone * (1 - t) + desktop * t;
}

/** 0 at or below `PHONE_ASPECT`, 1 at or above `DESKTOP_ASPECT`, smooth between. Garbage reads as a desktop. */
function desktopness(aspect: number): number {
  const wide = Number.isNaN(aspect) ? FALLBACK_ASPECT : aspect;
  const x = Math.min(1, Math.max(0, (wide - PHONE_ASPECT) / (DESKTOP_ASPECT - PHONE_ASPECT)));
  return x * x * (3 - 2 * x);
}

/** The layout and sheet scale for a viewport aspect (width over height). Continuous in `aspect`; the desktop's at 1.33 and up. */
export function layoutFor(aspect: number): StackLayout {
  const t = desktopness(aspect);
  const a = PHONE_LAYOUT;
  const b = DEFAULT_LAYOUT;
  return {
    layout: {
      xFocus: mix(a.xFocus, b.xFocus, t),
      pull: mix(a.pull, b.pull, t),
      drift: mix(a.drift, b.drift, t),
      lift: mix(a.lift, b.lift, t),
      yAhead: mix(a.yAhead, b.yAhead, t),
      depthAhead: mix(a.depthAhead, b.depthAhead, t),
      depthPast: mix(a.depthPast, b.depthPast, t),
      restTilt: mix(a.restTilt, b.restTilt, t),
      spin: mix(a.spin, b.spin, t),
      settleTilt: mix(a.settleTilt, b.settleTilt, t),
      yaw: mix(a.yaw, b.yaw, t),
      bend: mix(a.bend, b.bend, t),
      maxDistance: mix(a.maxDistance, b.maxDistance, t),
    },
    scale: mix(PHONE_SHEET_SCALE, DESKTOP_SHEET_SCALE, t),
  };
}

export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

/** A mobile browser's URL bar moves the height by 50 to 100 px while the page scrolls; anything under this is that. */
export const HEIGHT_NOISE_PX = 120;

/**
 * Whether the scene has to lay itself out again: the width changed at all (rotation, a window drag), or the height
 * changed by `HEIGHT_NOISE_PX` or more (rotation, a keyboard). Compared with the size last laid out, not the last one
 * seen, so a run of small steps cannot add up unnoticed.
 */
export function viewportChanged(laidOut: ViewportSize, now: ViewportSize): boolean {
  return now.width !== laidOut.width || Math.abs(now.height - laidOut.height) >= HEIGHT_NOISE_PX;
}

export interface CanvasSize {
  /** The drawing buffer's size, in CSS pixels; three.js multiplies it by the pixel ratio. */
  readonly width: number;
  readonly height: number;
  /** Whether three.js may write the canvas's CSS box. It never may: the host's CSS owns that box. */
  readonly updateStyle: boolean;
}

/**
 * How the canvas is sized for the host's box, taken when the resize is seen rather than from the size last laid out.
 * The CSS box is the host's (`[&_canvas]:size-full` in `PaperStack.tsx`), so it follows the host through a resize too
 * small to re-lay out — the URL bar sliding on a phone. That only holds while three.js keeps its hands off the box:
 * with `updateStyle` it writes the laid-out size into the canvas's style in px, which is what left the canvas up to
 * `HEIGHT_NOISE_PX` shorter or taller than the host after an ignored resize.
 */
export function canvasSizing(host: ViewportSize): CanvasSize {
  return { width: Math.max(host.width, 1), height: Math.max(host.height, 1), updateStyle: false };
}

/** A viewport whose short side is under this is a phone, held or turned. */
export const PHONE_SHORT_SIDE = 600;
export const PHONE_PIXEL_BUDGET = 1.25;

/** `pixelRatioFor`, held lower on a phone: the sheets are soft paper, and a phone screen is where the pixels cost most. */
export function stackPixelRatio(devicePixelRatio: number, viewportWidth: number, viewportHeight: number): number {
  const base = pixelRatioFor(devicePixelRatio, viewportWidth);
  return Math.min(viewportWidth, viewportHeight) < PHONE_SHORT_SIDE ? Math.min(base, PHONE_PIXEL_BUDGET) : base;
}
