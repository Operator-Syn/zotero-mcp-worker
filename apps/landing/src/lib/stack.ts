/**
 * The maths behind the scroll-driven paper stack: where each sheet goes for a given scroll position, whether the 3D
 * runs at all, and how a sheet eases toward where it should be. Nothing here touches three.js or the DOM, so all of it
 * is tested without a browser; the scene only reads these numbers and applies them.
 *
 * World units: the camera frames the viewport so that the visible height at z = 0 is 2 (y from -1 to 1) and the
 * visible width is 2 * aspect. Positive z is toward the camera. Angles are radians.
 */

/** How many sheets the stack holds. */
export const SHEET_COUNT = 6;

/** Below this viewport width the page stays plain: the stack sits behind content a narrow screen has no room to show. */
export const MIN_VIEWPORT_WIDTH = 768;

export const POSE_KEYS = ['x', 'y', 'z', 'rotX', 'rotY', 'rotZ', 'bend'] as const;
export type PoseKey = (typeof POSE_KEYS)[number];
export type Pose = Readonly<Record<PoseKey, number>>;
export type MutablePose = Record<PoseKey, number>;

export interface Layout {
  /** Sideways position of the focused sheet, as a fraction of the half-width. */
  readonly xFocus: number;
  /** How far a sheet still to come sits toward the middle of the page, at most. */
  readonly pull: number;
  /**
   * How much farther out, per sheet of distance, a sheet that has been read flies. It has to be clear of the sheet two
   * places behind it on the same side by the time their depths swap, about one sheet of scroll later, or one passes
   * through the other: `tests/stackCrossing.test.ts` replays the scene and fails when it does.
   */
  readonly drift: number;
  /** How much higher, per sheet of distance, a sheet that has been read rises. */
  readonly lift: number;
  /** How much lower, per sheet of distance, a sheet still to come sits. */
  readonly yAhead: number;
  /** Depth per sheet of distance for a sheet still to come. Smaller than `depthPast`, so the next sheet wins a tie. */
  readonly depthAhead: number;
  /** Depth per sheet of distance for a sheet already read. */
  readonly depthPast: number;
  /** The tilt every sheet rests at, turned away from the page. */
  readonly restTilt: number;
  /** Extra tilt per sheet of distance once a sheet has been read. */
  readonly spin: number;
  /** Tilt a sheet still to come gives back as it settles into the pile. */
  readonly settleTilt: number;
  /** Turn about the vertical axis, toward the page. */
  readonly yaw: number;
  /** Peak curl while a sheet is passing between resting and flying off. */
  readonly bend: number;
  /** Distance, in sheets, beyond which a sheet stops moving, so poses stay bounded. */
  readonly maxDistance: number;
}

export const DEFAULT_LAYOUT: Layout = {
  xFocus: 0.78,
  pull: 0.18,
  drift: 1.5,
  lift: 0.3,
  yAhead: 0.06,
  depthAhead: 0.5,
  depthPast: 0.65,
  restTilt: 0.12,
  spin: 0.35,
  settleTilt: 0.05,
  yaw: 0.18,
  bend: 0.9,
  maxDistance: 6,
};

const FALLBACK_ASPECT = 1.6;

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Where the page is, in beats. `centers` are the document-space middles of the elements that mark a beat, top to
 * bottom; `pivot` is the document-space line being read (the middle of the viewport). The result runs from 0, at or
 * above the first beat, to `centers.length - 1`, at or below the last, and is fractional between two. Equal or
 * out-of-order centres never produce NaN.
 */
export function beatPosition(centers: readonly number[], pivot: number): number {
  const count = centers.length;
  if (count < 2 || !Number.isFinite(pivot)) return 0;
  const first = centers[0] ?? 0;
  if (pivot < first) return 0;
  for (let index = 0; index < count - 1; index += 1) {
    const low = centers[index] ?? 0;
    const high = centers[index + 1] ?? 0;
    if (pivot < high) {
      // Here pivot >= low (the first beat was checked above, and every earlier step failed `pivot < high`) and
      // pivot < high, so high > low: the span is positive whatever order the centres came in, and t is in [0, 1).
      return index + (pivot - low) / (high - low);
    }
  }
  return count - 1;
}

/** Spread the beats evenly across the sheets: the first beat focuses the first sheet, the last beat the last. */
export function focusFor(beat: number, beatCount: number, sheetCount: number): number {
  if (beatCount <= 1 || sheetCount <= 1) return 0;
  const last = beatCount - 1;
  return (clamp(finiteOr(beat, 0), 0, last) / last) * (sheetCount - 1);
}

/**
 * The pose of one sheet when `focus` is the (fractional) index of the sheet at the front. Sheet `index` lives on one
 * side of the page for good (even indexes left, odd right). The focused sheet comes forward; the ones still to come
 * pile up behind it; the ones already read curl, spin and fly off to their side. Every field moves continuously with
 * `focus`.
 */
export function sheetPose(index: number, focus: number, aspect: number, layout: Layout = DEFAULT_LAYOUT): Pose {
  const side = index % 2 === 0 ? -1 : 1;
  const wide = finiteOr(aspect, FALLBACK_ASPECT);
  const offset = clamp(index - finiteOr(focus, 0), -layout.maxDistance, layout.maxDistance);
  const ahead = Math.max(offset, 0);
  const past = Math.max(-offset, 0);
  const distance = Math.abs(offset);

  const x = side * wide * (layout.xFocus - layout.pull * Math.min(ahead, 1) + layout.drift * past);
  const y = layout.lift * past - layout.yAhead * ahead;
  const z = -(layout.depthAhead * ahead + layout.depthPast * past);
  const rotZ = side * (layout.restTilt + layout.spin * past - layout.settleTilt * Math.min(ahead, 1));
  const rotY = -side * layout.yaw * Math.min(distance, 1);
  const rotX = 0.05 * Math.min(distance, 1);
  const curl = Math.sin(Math.PI * Math.min(distance, 1)) * layout.bend;
  // A sheet being read lifts at its edges toward the viewer, and one arriving bulges away from them. The other way round,
  // the leaving sheet's edges curl back into the sheet behind it (by as much as 0.3 units, against a gap of about 0.15).
  const bend = offset > 0 ? -curl : curl;

  return { x, y, z, rotX, rotY, rotZ, bend };
}

/**
 * Ease `current` toward `target`, independent of frame rate: two half steps land where one whole step does, and it
 * never overshoots. A step that is negative or not a number leaves the value alone rather than running backwards.
 */
export function damp(current: number, target: number, rate: number, dt: number): number {
  if (!(dt > 0) || !Number.isFinite(dt) || !(rate > 0)) return current;
  return target + (current - target) * Math.exp(-rate * dt);
}

/** True when no field of the two poses differs by more than `epsilon`: the point at which the loop can go idle. */
export function settled(a: Pose, b: Pose, epsilon: number): boolean {
  return POSE_KEYS.every((key) => Math.abs(a[key] - b[key]) <= epsilon);
}

export interface Environment {
  readonly motionReduced: boolean;
  readonly viewportWidth: number;
  readonly hasWebGL2: boolean;
  /** `navigator.connection.saveData`. */
  readonly saveData: boolean;
  /** `navigator.deviceMemory`, or null where the browser does not say. */
  readonly deviceMemoryGb: number | null;
  /** `navigator.hardwareConcurrency`, or null where the browser does not say. */
  readonly cpuThreads: number | null;
}

export type Withheld = 'motion-reduced' | 'no-webgl2' | 'narrow-viewport' | 'save-data' | 'low-memory' | 'few-cores';

/**
 * The first reason the stack should not run, or null when it should. The plain page is always the fallback, so
 * every reason here is a way of keeping the page exactly as it was.
 */
export function whyNot3d(env: Environment): Withheld | null {
  if (env.motionReduced) return 'motion-reduced';
  if (!env.hasWebGL2) return 'no-webgl2';
  if (env.viewportWidth < MIN_VIEWPORT_WIDTH) return 'narrow-viewport';
  if (env.saveData) return 'save-data';
  if (env.deviceMemoryGb !== null && env.deviceMemoryGb <= 2) return 'low-memory';
  if (env.cpuThreads !== null && env.cpuThreads <= 2) return 'few-cores';
  return null;
}

/** The pixel ratio to render at: the device's, held between 1 and a budget that tightens on very wide screens. */
export function pixelRatioFor(devicePixelRatio: number, viewportWidth: number): number {
  const budget = viewportWidth >= 1600 ? 1.25 : 1.5;
  return clamp(finiteOr(devicePixelRatio, 1), 1, budget);
}
