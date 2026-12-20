import { CanvasTexture } from 'three';
import { mulberry32 } from '~/lib/paperTexture';

/**
 * The painted surfaces of the contract scroll, drawn once on a canvas in the page's own tokens (src/styles/app.css):
 * the old-paper cream, the red pen, the blue pen, ink. Each returns null when the browser will not give a 2D context,
 * and the scene then does not start, the same as the paper stack.
 */

const PAPER_EDGE = '#d9d0b6';
const INK = '29, 27, 24';
const RED = '191, 53, 43';
const BLUE = '37, 64, 138';

function canvas(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] | null {
  const element = document.createElement('canvas');
  element.width = width;
  element.height = height;
  const context = element.getContext('2d');
  return context === null ? null : [element, context];
}

function texture(element: HTMLCanvasElement): CanvasTexture {
  const made = new CanvasTexture(element);
  made.anisotropy = 4;
  return made;
}

/** One long leaf of a contract: cream paper, ruled blocks of unreadable small print, a heading, a few marks in pen. */
export function leafTexture(): CanvasTexture | null {
  const made = canvas(512, 1024);
  if (made === null) return null;
  const [element, c] = made;
  const random = mulberry32(0x5c701);

  const ground = c.createLinearGradient(0, 0, 0, 1024);
  ground.addColorStop(0, '#f3eddc');
  ground.addColorStop(1, '#e9e1cb');
  c.fillStyle = ground;
  c.fillRect(0, 0, 512, 1024);

  for (let fibre = 0; fibre < 2600; fibre += 1) {
    c.fillStyle = `rgba(120, 92, 44, ${0.015 + random() * 0.03})`;
    c.fillRect(random() * 512, random() * 1024, 1 + random() * 2, 1);
  }

  // Heading, then paragraphs of small print as blocks of word-lengths. Nothing here is a claim, so nothing is readable.
  c.fillStyle = `rgba(${INK}, 0.62)`;
  c.beginPath();
  c.roundRect(64, 70, 230, 15, 3);
  c.fill();
  c.fillStyle = `rgba(${INK}, 0.3)`;
  c.beginPath();
  c.roundRect(64, 100, 130, 8, 3);
  c.fill();

  let y = 150;
  while (y < 960) {
    const lines = 5 + Math.floor(random() * 5);
    for (let line = 0; line < lines && y < 960; line += 1) {
      let x = 64;
      const last = line === lines - 1;
      const end = last ? 64 + 120 + random() * 160 : 448;
      while (x < end) {
        const word = Math.min(14 + random() * 56, end - x);
        c.fillStyle = `rgba(${INK}, ${0.26 + random() * 0.1})`;
        c.beginPath();
        c.roundRect(x, y, word, 6.5, 2.5);
        c.fill();
        x += word + 7;
      }
      y += 19;
    }
    y += 26;
  }

  // The reviewer's pen has been through it: a red underline, a red margin circle, a blue tick.
  c.lineCap = 'round';
  c.lineWidth = 3.2;
  c.strokeStyle = `rgba(${RED}, 0.72)`;
  c.beginPath();
  c.moveTo(70, 337);
  for (let step = 1; step <= 14; step += 1) c.lineTo(70 + step * 16, 337 + Math.sin(step * 1.7) * 1.6 + random() * 1.4);
  c.stroke();
  c.beginPath();
  c.ellipse(470, 520, 15, 22, 0.3, 0, Math.PI * 2);
  c.stroke();
  c.strokeStyle = `rgba(${BLUE}, 0.7)`;
  c.beginPath();
  c.moveTo(22, 730);
  c.lineTo(32, 744);
  c.lineTo(52, 712);
  c.stroke();
  c.strokeStyle = `rgba(${RED}, 0.6)`;
  c.beginPath();
  c.moveTo(24, 860);
  c.quadraticCurveTo(38, 840, 52, 866);
  c.stroke();

  // Age at the edges, so a flat leaf reads as paper and not as a card.
  const left = c.createLinearGradient(0, 0, 70, 0);
  left.addColorStop(0, 'rgba(140, 104, 48, 0.2)');
  left.addColorStop(1, 'rgba(140, 104, 48, 0)');
  c.fillStyle = left;
  c.fillRect(0, 0, 70, 1024);
  const right = c.createLinearGradient(442, 0, 512, 0);
  right.addColorStop(0, 'rgba(140, 104, 48, 0)');
  right.addColorStop(1, 'rgba(140, 104, 48, 0.2)');
  c.fillStyle = right;
  c.fillRect(442, 0, 70, 1024);

  return texture(element);
}

/** The end of a roll seen square on: the wound layers as rings, the dowel as the dark middle. */
export function rollEndTexture(): CanvasTexture | null {
  const made = canvas(256, 256);
  if (made === null) return null;
  const [element, c] = made;
  const random = mulberry32(0x201);
  c.fillStyle = PAPER_EDGE;
  c.fillRect(0, 0, 256, 256);
  for (let radius = 124; radius > 22; radius -= 2.4) {
    const tone = 205 + Math.floor(random() * 28);
    c.strokeStyle = `rgb(${tone}, ${tone - 8}, ${tone - 34})`;
    c.lineWidth = 1.3;
    c.beginPath();
    c.arc(128, 128, radius, 0, Math.PI * 2);
    c.stroke();
  }
  c.fillStyle = '#6b4a2b';
  c.beginPath();
  c.arc(128, 128, 21, 0, Math.PI * 2);
  c.fill();
  c.strokeStyle = 'rgba(40, 26, 12, 0.7)';
  c.lineWidth = 2;
  c.stroke();
  return texture(element);
}

/** Turned wood: a warm brown with long grain. */
export function woodTexture(): CanvasTexture | null {
  const made = canvas(64, 256);
  if (made === null) return null;
  const [element, c] = made;
  const random = mulberry32(0x77d);
  c.fillStyle = '#7a5530';
  c.fillRect(0, 0, 64, 256);
  for (let streak = 0; streak < 90; streak += 1) {
    const dark = random() < 0.55;
    c.fillStyle = dark ? `rgba(48, 28, 10, ${0.12 + random() * 0.2})` : `rgba(190, 140, 80, ${0.1 + random() * 0.16})`;
    c.fillRect(random() * 64, 0, 0.8 + random() * 2.2, 256);
  }
  return texture(element);
}

/** Red wax with the page's mark pressed into it: a highlight up and left, a shadow down and right. */
export function sealTexture(): CanvasTexture | null {
  const made = canvas(256, 256);
  if (made === null) return null;
  const [element, c] = made;
  const body = c.createRadialGradient(100, 96, 8, 128, 128, 140);
  body.addColorStop(0, '#d2473a');
  body.addColorStop(0.55, '#a8271e');
  body.addColorStop(1, '#6e150f');
  c.fillStyle = body;
  c.fillRect(0, 0, 256, 256);

  c.strokeStyle = 'rgba(255, 190, 170, 0.28)';
  c.lineWidth = 4;
  c.beginPath();
  c.arc(128, 128, 96, 0, Math.PI * 2);
  c.stroke();
  c.strokeStyle = 'rgba(50, 6, 4, 0.42)';
  c.lineWidth = 3;
  c.beginPath();
  c.arc(128, 128, 104, 0, Math.PI * 2);
  c.stroke();

  const mark = new Path2D('M5 36 L18 14 L31 36 M30 8 v12 M24 14 h12');
  const press = (dx: number, dy: number, colour: string) => {
    c.save();
    c.translate(128 + dx - 22 * 3.2, 128 + dy - 22 * 3.2);
    c.scale(3.2, 3.2);
    c.strokeStyle = colour;
    c.lineWidth = 4.2;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.stroke(mark);
    c.restore();
  };
  press(2.5, 2.5, 'rgba(255, 196, 178, 0.45)');
  press(-1.6, -1.6, 'rgba(46, 5, 3, 0.7)');
  press(0, 0, 'rgba(120, 24, 16, 0.95)');
  return texture(element);
}

/** A soft dark pool the scroll stands in, with alpha, so it sits on the desk and not in the air. */
export function shadowTexture(): CanvasTexture | null {
  const made = canvas(128, 256);
  if (made === null) return null;
  const [element, c] = made;
  c.shadowColor = 'rgba(70, 48, 12, 0.5)';
  c.shadowBlur = 26;
  c.fillStyle = 'rgba(70, 48, 12, 0.5)';
  c.beginPath();
  c.roundRect(30, 26, 68, 204, 12);
  c.fill();
  return texture(element);
}
