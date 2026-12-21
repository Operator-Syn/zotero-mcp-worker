/**
 * The wax seal a donation earns, modelled in `src/three/seal.sculta` and carried onto the allowance drawer's front while a
 * boost is live. Nothing here is invented: every number is the model's, and `tests/jsdom/sealSource.test.ts` reads the
 * `.sculta` source and fails when the two drift. The shape is rebuilt from these numbers rather than shipped as a mesh, the
 * same way the cabinet's is, so the file in the repository stays the one description of the object.
 */
export const SEAL = {
  /** Radius of the dollop, at the wax's widest. */
  sealR: 0.095,
  /** How high the wax stands off the drawer. */
  sealH: 0.026,
  /** The stamped ring on its face, and the width of the groove. */
  ringR: 0.052,
  ringT: 0.005,
  /** How far the ribbon's top edge tucks inside the rim, so the two meet as one object. */
  tuck: 0.025,
  /** The ribbon: width, how far it hangs, and its thickness. */
  ribbonW: 0.082,
  ribbonH: 0.11,
  ribbonT: 0.006,
} as const;

/** How many points the ribbon's curved top edge is drawn with. The model and the shape below must agree. */
export const SEAL_ARC_POINTS = 9;

/**
 * Where it stands, in the drawer's own units: pressed onto the label rather than floating beside it, low and to the right
 * where the handwritten figure is not, shrunk to a seal's size. `lift` is how far it stands off the label's face, so the wax
 * is in front of the card rather than half behind it.
 */
export const SEAL_PLACEMENT = { scale: 0.58, x: 0.31, y: -0.1, lift: 0.004 } as const;

export interface SealProfilePoint {
  readonly r: number;
  readonly z: number;
}

/**
 * The wax's silhouette, revolved: it leaves the drawer flat, rounds over the rim and domes across the face. The same seven
 * points the model revolves, in the scene's own terms.
 */
export function waxProfile(): SealProfilePoint[] {
  const { sealR: r, sealH: h } = SEAL;
  return [
    { r: 0, z: 0 },
    { r: r * 0.55, z: 0 },
    { r: r * 0.88, z: h * 0.2 },
    { r, z: h * 0.46 },
    { r: r * 0.92, z: h * 0.8 },
    { r: r * 0.6, z: h * 0.97 },
    { r: 0, z: h },
  ];
}

export interface SealPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * The ribbon's outline: a top edge curved to follow the rim (so it tucks under the wax rather than floating beside it), a
 * straight drop on each side, and a notch cut up the middle of the tail.
 */
export function ribbonOutline(): SealPoint[] {
  const { sealR: r, tuck, ribbonW: w, ribbonH: h } = SEAL;
  const edge = (i: number) => -w * 0.5 + (w * i) / (SEAL_ARC_POINTS - 1);
  const arc: SealPoint[] = [];
  for (let i = 0; i < SEAL_ARC_POINTS; i += 1) {
    const x = edge(i);
    arc.push({ x, y: -Math.sqrt(r * r - x * x) + tuck });
  }
  return [...arc, { x: w * 0.44, y: -r - h }, { x: 0, y: -r - h * 0.72 }, { x: -w * 0.44, y: -r - h }];
}
