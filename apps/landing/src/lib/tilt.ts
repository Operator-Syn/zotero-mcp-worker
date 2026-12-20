export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface Lean {
  /** Degrees about the horizontal axis: positive tips the top edge away. */
  readonly rx: number;
  /** Degrees about the vertical axis: positive turns the right edge away. */
  readonly ry: number;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * How far a surface leans toward a pointer. The pointer at the centre means flat; at an edge, `max` degrees toward
 * it. A pointer outside the box is held at the edge, and a zero-sized box is flat rather than a division by zero.
 */
export function leanToward(box: Box, x: number, y: number, max: number): Lean {
  if (box.width <= 0 || box.height <= 0) return { rx: 0, ry: 0 };
  const nx = clamp(((x - box.left) / box.width) * 2 - 1, -1, 1);
  const ny = clamp(((y - box.top) / box.height) * 2 - 1, -1, 1);
  // `|| 0` turns a negative zero at the centre into a plain zero, so the style never reads "-0.00deg".
  return { rx: -ny * max || 0, ry: nx * max || 0 };
}
