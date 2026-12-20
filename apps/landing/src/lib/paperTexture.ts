/**
 * What is drawn on each sheet of the stack, as numbers: the paper tone, the ruling, the lines of faint text, and a few
 * low-contrast red-pen marks. Seeded by the sheet's index so every sheet differs and the same sheet is the same on
 * every visit. The scene turns a plan into pixels; nothing here touches a canvas.
 */

export type MarkKind = 'strike' | 'circle' | 'tick' | 'squiggle';

/** Positions and sizes are fractions of the sheet (0 to 1 across and down); angles are radians. */
export interface Mark {
  readonly kind: MarkKind;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
  readonly alpha: number;
  readonly seed: number;
}

export interface TextLine {
  readonly y: number;
  readonly x0: number;
  readonly x1: number;
}

export interface SheetPlan {
  readonly seed: number;
  /** 0 is the page's new paper, 1 its old paper. */
  readonly tone: number;
  readonly ruled: boolean;
  /** x of the red margin line. */
  readonly marginX: number;
  readonly ruleGap: number;
  readonly lines: readonly TextLine[];
  readonly marks: readonly Mark[];
}

/** Marks stay faint: text on the bare desk must stay as legible as it is today. */
export const MARK_ALPHA_MIN = 0.15;
export const MARK_ALPHA_MAX = 0.27;

const KINDS: readonly MarkKind[] = ['strike', 'circle', 'tick', 'squiggle'];

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedFor(index: number): number {
  return (Math.imul(index + 1, 2654435761) ^ 0x9e3779b9) >>> 0;
}

function between(random: () => number, low: number, high: number): number {
  return low + (high - low) * random();
}

/** Size ranges as [min, max] for width and height, in fractions of the sheet. */
const SIZES: Readonly<Record<MarkKind, { width: [number, number]; height: [number, number] }>> = {
  strike: { width: [0.22, 0.4], height: [0.004, 0.016] },
  circle: { width: [0.14, 0.24], height: [0.05, 0.08] },
  tick: { width: [0.08, 0.13], height: [0.03, 0.05] },
  squiggle: { width: [0.2, 0.34], height: [0.012, 0.022] },
};

export function planSheet(index: number): SheetPlan {
  const seed = seedFor(index);
  const random = mulberry32(seed);

  const lines: TextLine[] = [];
  let y = 0.09;
  while (y < 0.93) {
    const gap = random() < 0.14;
    if (!gap) {
      const x0 = 0.2;
      lines.push({ y, x0, x1: x0 + between(random, 0.45, 0.72) });
    }
    y += gap ? 0.07 : 0.0425;
  }

  // Every sheet gets at least three of the four kinds, in an order of its own.
  const order = KINDS.map((kind) => ({ kind, at: random() })).sort((p, q) => p.at - q.at);
  const count = random() < 0.5 ? 3 : 4;
  const marks = order.slice(0, count).map(({ kind }): Mark => {
    const size = SIZES[kind];
    return {
      kind,
      x: between(random, 0.34, 0.74),
      y: between(random, 0.14, 0.86),
      width: between(random, size.width[0], size.width[1]),
      height: between(random, size.height[0], size.height[1]),
      rotation: between(random, -0.16, 0.16),
      alpha: between(random, MARK_ALPHA_MIN, MARK_ALPHA_MAX),
      seed: Math.floor(random() * 0xffffffff),
    };
  });

  return {
    seed,
    tone: random(),
    ruled: index % 3 !== 1,
    marginX: between(random, 0.13, 0.16),
    ruleGap: between(random, 0.036, 0.045),
    lines,
    marks,
  };
}
