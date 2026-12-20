import { CanvasTexture } from 'three';
import { mulberry32 } from '~/lib/paperTexture';

/**
 * The painted surfaces of the contract scroll, drawn once on a canvas in the page's own tokens (src/styles/app.css):
 * the old-paper cream and the wax red. Each returns null when the browser will not give a 2D context,
 * and the scene then does not start, the same as the paper stack.
 */

const PAPER_EDGE = '#d9d0b6';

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
