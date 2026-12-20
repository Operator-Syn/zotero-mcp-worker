import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NO_SCRIPT_CSS } from '~/lib/noScript';

/**
 * The page's motion is meant to be quick and physical. These pins hold the scale in app.css so a later edit cannot
 * quietly slow it back down, and hold the reduced-motion and no-script fallbacks that the speed depends on.
 */
const css = readFileSync(fileURLToPath(new URL('../src/styles/app.css', import.meta.url)), 'utf8');

function milliseconds(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s)$/.exec(value.trim());
  if (match === null) throw new Error(`not a duration: ${value}`);
  const [, amount = '0', unit] = match;
  return unit === 's' ? Number(amount) * 1000 : Number(amount);
}

function token(name: string): string {
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(css);
  if (match?.[1] === undefined) throw new Error(`no token ${name}`);
  return match[1];
}

describe('the motion scale', () => {
  it('keeps every step short: nothing but the idle loops is slower than 600ms', () => {
    for (const name of ['--dur-tick', '--dur-fast', '--dur-base', '--dur-slow']) {
      expect(milliseconds(token(name))).toBeLessThanOrEqual(600);
    }
  });

  it('runs the entrance animations at or under half a second', () => {
    for (const name of [
      '--animate-ink-wipe',
      '--animate-draw',
      '--animate-stamp',
      '--animate-rise',
      '--animate-tally',
    ]) {
      const duration = /\s(\d+ms)\s/.exec(token(name))?.[1];
      expect(duration, name).toBeDefined();
      expect(milliseconds(duration ?? '9999ms'), name).toBeLessThanOrEqual(500);
    }
  });

  it('springs: a spring curve is defined, with a cubic-bezier overshoot as the fallback', () => {
    expect(css).toMatch(/--ease-spring:\s*cubic-bezier\(0\.34, 1\.56, 0\.64, 1\)/);
    expect(css).toMatch(/--ease-spring:\s*linear\(/);
  });

  it('reveals from a direction as well as from below, and the reveal is not slower than the scale', () => {
    expect(css).toContain('[data-reveal="left"]');
    expect(css).toContain('[data-reveal="right"]');
    const reveal = /\[data-reveal\] \{[\s\S]*?\n {2}\}/.exec(css)?.[0] ?? '';
    expect(reveal).toContain('var(--dur-slow)');
    expect(reveal).not.toMatch(/\b(7|8|9)\d\dms|\b1\d{3}ms/);
  });
});

describe('the fallbacks the speed depends on', () => {
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));

  it('flattens every reveal property, the lean and the strokes under reduced motion', () => {
    expect(reduced).toMatch(
      /\[data-reveal\] \{[^}]*opacity: 1;[^}]*translate: none;[^}]*rotate: none;[^}]*scale: none;/,
    );
    expect(reduced).toMatch(/\.tilt-3d \{[^}]*transform: none;/);
    expect(reduced).toContain('stroke-dashoffset: 0');
  });

  it('starts every reveal hidden in CSS, so the no-script lift in the root document is what shows it', () => {
    expect(css).toMatch(/\[data-reveal\] \{[^}]*opacity: 0;/);
  });

  it('lifts, with script off, every property the hidden reveal state sets', () => {
    const hidden = /\[data-reveal\] \{([^}]*)\}/.exec(css)?.[1] ?? '';
    const properties = [...hidden.matchAll(/^\s*(opacity|translate|rotate|scale):/gm)].map((match) => match[1]);
    expect(properties.sort()).toEqual(['opacity', 'rotate', 'scale', 'translate']);
    const lifted = /\[data-reveal\]\{([^}]*)\}/.exec(NO_SCRIPT_CSS)?.[1] ?? '';
    for (const property of properties) expect(lifted, property).toContain(`${property}:`);
  });

  it("turns motion off through two blocks that hold identical rules: the system request and the visitor's own off", () => {
    const media = css.indexOf('@media (prefers-reduced-motion: reduce) {');
    const mediaBody = css.slice(
      media + '@media (prefers-reduced-motion: reduce) {'.length,
      css.indexOf('\n}\n', media),
    );
    const offStart = css.indexOf('html[data-motion="off"] {', media);
    const offBody = css.slice(offStart);
    // Strip the selector prefixes and the indent the media query adds, then the rules must be the same text.
    const normalise = (text: string) =>
      text
        .replaceAll('html:not([data-motion="on"])', 'ROOT')
        .replaceAll('html[data-motion="off"]', 'ROOT')
        .replaceAll(/^ {2}/gm, '')
        .replaceAll(/\s+/g, ' ')
        .trim();
    expect(normalise(offBody)).toBe(normalise(mediaBody));
    expect(normalise(mediaBody)).toContain('ROOT [data-reveal]');
  });

  it("never zeroes motion unconditionally: every reset sits behind the system request or the visitor's off", () => {
    const outside = css.slice(0, css.indexOf('@media (prefers-reduced-motion: reduce) {'));
    expect(outside).not.toContain('animation-duration: 0.01ms');
    expect(outside).not.toContain('transition-duration: 0.01ms');
  });

  it('lets a visitor who chose on override the system: the media block excludes data-motion="on"', () => {
    const media = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce) {'));
    expect(media).toContain('html:not([data-motion="on"])');
    expect(media).not.toMatch(/\n {2}(\[data-reveal\]|\.tilt-3d|\*)/);
  });
});
