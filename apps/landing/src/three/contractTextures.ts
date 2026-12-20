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
  const random = mulberry32(0x5ea1);

  // The material does not blend alpha, so every pixel of this texture is drawn: a transparent corner would come out
  // black and ring the seal with a black halo. The corners are the wax's shadowed edge instead.
  c.fillStyle = '#5c1009';
  c.fillRect(0, 0, 256, 256);

  // Wax pressed by hand: the edge wanders a little all the way round rather than being a printed disc.
  c.fillStyle = '#7d1710';
  c.beginPath();
  for (let step = 0; step <= 96; step += 1) {
    const angle = (step / 96) * Math.PI * 2;
    const radius = 108 + Math.sin(angle * 5) * 3.5 + (random() - 0.5) * 5;
    const x = 128 + Math.cos(angle) * radius;
    const y = 128 + Math.sin(angle) * radius;
    if (step === 0) c.moveTo(x, y);
    else c.lineTo(x, y);
  }
  c.closePath();
  c.fill();

  // The pressed face: lit from the top left, falling away to the bottom right.
  const body = c.createRadialGradient(104, 100, 6, 128, 128, 104);
  body.addColorStop(0, '#c8402f');
  body.addColorStop(0.55, '#aa291f');
  body.addColorStop(1, '#7d1810');
  c.fillStyle = body;
  c.beginPath();
  c.arc(128, 128, 92, 0, Math.PI * 2);
  c.fill();

  // The rim the die left. Light, not black: a dark ring at this size reads as a hole.
  c.lineWidth = 6;
  c.strokeStyle = 'rgba(255, 198, 178, 0.3)';
  c.beginPath();
  c.arc(128, 128, 84, Math.PI * 1.02, Math.PI * 1.98);
  c.stroke();
  c.lineWidth = 5;
  c.strokeStyle = 'rgba(96, 18, 12, 0.45)';
  c.beginPath();
  c.arc(128, 128, 84, Math.PI * 0.02, Math.PI * 0.98);
  c.stroke();

  /**
   * The die's letter, pressed into the wax: three bars and a stem with slab feet, wide enough to survive being drawn
   * about 34 pixels across. Drawn three times, offset, as the lit edge and the shadow it casts.
   */
  const letter = (colour: string, weight: number, dx: number, dy: number) => {
    c.save();
    c.translate(128 + dx, 128 + dy);
    // A cylinder's cap maps the texture across the cap's own axes, which turns it a quarter turn on screen; the die's
    // letter is drawn against that so the E stands upright.
    c.rotate(-Math.PI / 2);
    c.strokeStyle = colour;
    c.fillStyle = colour;
    c.lineCap = 'butt';
    c.lineJoin = 'miter';
    c.lineWidth = weight;
    c.beginPath();
    c.moveTo(-30, -54);
    c.lineTo(-30, 54);
    c.moveTo(-30, -54);
    c.lineTo(34, -54);
    c.moveTo(-30, 0);
    c.lineTo(26, 0);
    c.moveTo(-30, 54);
    c.lineTo(34, 54);
    c.stroke();
    c.restore();
  };
  letter('rgba(255, 205, 186, 0.42)', 14, -2.5, -2.5);
  letter('rgba(58, 7, 4, 0.6)', 14, 2.5, 2.5);
  letter('rgba(112, 20, 14, 1)', 14, 0, 0);
  return texture(element);
}
