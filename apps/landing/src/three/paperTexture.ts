import { CanvasTexture } from 'three';
import { type Mark, mulberry32, planSheet } from '~/lib/paperTexture';

export const TEXTURE_WIDTH = 512;
export const TEXTURE_HEIGHT = 724;

// The page's tokens (src/styles/app.css), as bytes.
const PAPER: readonly [number, number, number] = [0xf8, 0xf5, 0xec];
const PAPER_OLD: readonly [number, number, number] = [0xef, 0xe9, 0xd8];
const RED_PEN = '191, 53, 43';
const INK = '29, 27, 24';

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function wobble(random: () => number, amount: number): number {
  return (random() - 0.5) * 2 * amount;
}

function trace(context: CanvasRenderingContext2D, steps: number, point: (t: number) => readonly [number, number]) {
  for (let step = 0; step <= steps; step += 1) {
    const [x, y] = point(step / steps);
    if (step === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  }
}

function drawMark(context: CanvasRenderingContext2D, mark: Mark): void {
  const random = mulberry32(mark.seed);
  const w = mark.width * TEXTURE_WIDTH;
  const h = mark.height * TEXTURE_HEIGHT;
  context.save();
  context.translate(mark.x * TEXTURE_WIDTH, mark.y * TEXTURE_HEIGHT);
  context.rotate(mark.rotation);
  context.strokeStyle = `rgba(${RED_PEN}, ${mark.alpha})`;
  context.lineWidth = 3.4;
  context.lineCap = 'round';
  context.beginPath();
  if (mark.kind === 'strike') {
    trace(context, 1, (t) => [(t - 0.5) * w, t * h + wobble(random, 2)]);
    trace(context, 1, (t) => [(t - 0.5) * w * 0.9, 5 + t * h + wobble(random, 2)]);
  } else if (mark.kind === 'circle') {
    trace(context, 44, (t) => [
      (Math.cos(t * 7.07) * w * (1 + t / 7)) / 2 + wobble(random, 1.6),
      (Math.sin(t * 7.07) * h * (1 + t / 7)) / 2 + wobble(random, 1.6),
    ]);
  } else if (mark.kind === 'tick') {
    trace(context, 2, (t) => [(t - 0.5) * w, t === 0.5 ? h : t * -h * 1.1]);
  } else {
    trace(context, 36, (t) => [(t - 0.5) * w, Math.sin(t * 22) * h + wobble(random, 0.8)]);
  }
  context.stroke();
  context.restore();
}

/** One sheet's face, drawn once: paper, grain, faint ruling and text, a red margin line and a few pen marks. */
export function paperTexture(index: number): CanvasTexture | null {
  const plan = planSheet(index);
  const canvas = document.createElement('canvas');
  canvas.width = TEXTURE_WIDTH;
  canvas.height = TEXTURE_HEIGHT;
  const context = canvas.getContext('2d');
  if (context === null) return null;

  const random = mulberry32(plan.seed);
  context.fillStyle = `rgb(${Math.round(mix(PAPER[0], PAPER_OLD[0], plan.tone))}, ${Math.round(
    mix(PAPER[1], PAPER_OLD[1], plan.tone),
  )}, ${Math.round(mix(PAPER[2], PAPER_OLD[2], plan.tone))})`;
  context.fillRect(0, 0, TEXTURE_WIDTH, TEXTURE_HEIGHT);

  for (let speck = 0; speck < 5000; speck += 1) {
    context.fillStyle = random() < 0.5 ? `rgba(${INK}, 0.035)` : 'rgba(255, 255, 255, 0.25)';
    context.fillRect(random() * TEXTURE_WIDTH, random() * TEXTURE_HEIGHT, 1 + random() * 1.5, 1 + random() * 1.5);
  }

  if (plan.ruled) {
    context.strokeStyle = `rgba(${INK}, 0.07)`;
    context.lineWidth = 1;
    for (let y = plan.ruleGap * 2; y < 1; y += plan.ruleGap) {
      context.beginPath();
      context.moveTo(0, y * TEXTURE_HEIGHT);
      context.lineTo(TEXTURE_WIDTH, y * TEXTURE_HEIGHT);
      context.stroke();
    }
  }

  context.strokeStyle = `rgba(${RED_PEN}, 0.32)`;
  context.lineWidth = 1.5;
  context.beginPath();
  context.moveTo(plan.marginX * TEXTURE_WIDTH, 0);
  context.lineTo(plan.marginX * TEXTURE_WIDTH, TEXTURE_HEIGHT);
  context.stroke();

  context.strokeStyle = `rgba(${INK}, 0.09)`;
  context.lineWidth = 3;
  for (const line of plan.lines) {
    context.beginPath();
    context.moveTo(line.x0 * TEXTURE_WIDTH, line.y * TEXTURE_HEIGHT);
    context.lineTo(line.x1 * TEXTURE_WIDTH, line.y * TEXTURE_HEIGHT);
    context.stroke();
  }

  for (const mark of plan.marks) drawMark(context, mark);

  const texture = new CanvasTexture(canvas);
  return texture;
}
