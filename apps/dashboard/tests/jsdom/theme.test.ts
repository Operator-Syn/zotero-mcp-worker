import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isMotionReduced, type MotionChoice, parseMotionChoice } from '~/lib/motion';
import {
  isMotionReduced as landingIsMotionReduced,
  parseMotionChoice as landingParse,
} from '../../../landing/src/lib/motion';

/**
 * The dashboard borrows the landing page's look, and a borrowed rule drifts unless something holds it. This file is
 * that something: the palette, the type, the motion scale and the reduced-motion rules are compared with
 * `apps/landing`'s, and fail when one side moves alone. The motion limits are also asserted outright, so the copy
 * cannot be edited into something slower and then "agree" by editing both.
 */

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const css = readFileSync(here('../../src/styles/app.css'), 'utf8');
const landingCss = readFileSync(here('../../../landing/src/styles/app.css'), 'utf8');

function tokens(source: string): Map<string, string> {
  const theme = /@theme \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? '';
  const found = new Map<string, string>();
  for (const match of theme.matchAll(/^ {2}(--[\w-]+):\s*([^;]+);/gm)) {
    const [, name = '', value = ''] = match;
    // `--animate-*` values are compared by their own test below, and a keyframe is not a token.
    found.set(name, value.trim());
  }
  return found;
}

function milliseconds(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s)$/.exec(value.trim());
  if (match === null) throw new Error(`not a duration: ${value}`);
  const [, amount = '0', unit] = match;
  return unit === 's' ? Number(amount) * 1000 : Number(amount);
}

describe('the palette, the type and the easing', () => {
  const mine = tokens(css);
  const theirs = tokens(landingCss);

  it('takes every colour, font and easing token from the landing page, with the same value', () => {
    const shared = [...mine.keys()].filter((name) => /^--(color|font|ease|dur)-/.test(name));
    expect(shared.length).toBeGreaterThanOrEqual(18);
    for (const name of shared) expect(mine.get(name), name).toBe(theirs.get(name));
  });

  it('has the whole palette, so a colour is never missing here and present there', () => {
    const palette = (map: Map<string, string>) => [...map.keys()].filter((name) => name.startsWith('--color-')).sort();
    expect(palette(mine)).toEqual(palette(theirs));
  });

  it('keeps the same spring, in both of its forms', () => {
    const spring = (source: string) =>
      /@supports \(transition-timing-function: linear\(0, 1\)\) \{[\s\S]*?\n\}/.exec(source)?.[0];
    expect(spring(css)).toBeDefined();
    expect(spring(css)).toBe(spring(landingCss));
  });

  it('keeps the keyframes it uses identical to the landing page’s', () => {
    const keyframes = (source: string, name: string) => {
      const start = source.indexOf(`@keyframes ${name} {`);
      return source.slice(start, source.indexOf('\n  }\n', start));
    };
    for (const name of ['rise', 'stamp']) {
      expect(keyframes(css, name), name).not.toBe('');
      expect(keyframes(css, name), name).toBe(keyframes(landingCss, name));
    }
  });

  it('serves the same font files, byte for byte, from its own public folder', () => {
    const own = here('../../public/fonts');
    const landing = here('../../../landing/public/fonts');
    const digest = (dir: string, file: string) =>
      createHash('sha256')
        .update(readFileSync(`${dir}/${file}`))
        .digest('hex');
    const files = readdirSync(landing).sort();
    expect(readdirSync(own).sort()).toEqual(files);
    for (const file of files) expect(digest(own, file), file).toBe(digest(landing, file));
  });

  it('names a font file that exists for every @font-face, and loads nothing from another host', () => {
    const urls = [...css.matchAll(/url\("([^"]+)"\)/g)].map((match) => match[1] ?? '');
    const fonts = urls.filter((url) => url.endsWith('.woff2'));
    expect(fonts.length).toBe(7);
    const present = readdirSync(here('../../public/fonts'));
    for (const url of fonts) expect(present, url).toContain(url.replace('/fonts/', ''));
    expect(css).not.toMatch(/url\(\s*["']?(https?:)?\/\//);
    expect(css).not.toMatch(/@import\s+(url\()?["']?(https?:)?\/\//);
  });
});

describe('what the dashboard owes DESIGN.md', () => {
  const rule = (selector: string) => {
    const start = css.indexOf(`\n  ${selector} {`);
    expect(start, selector).toBeGreaterThan(-1);
    return css.slice(start, css.indexOf('\n  }', start));
  };

  it('makes the small pen button at least 44px tall', () => {
    expect(rule('.pen-button-small')).toContain('min-height: 2.75rem');
  });

  it('sets the donation note and its badge in palette colours only', () => {
    for (const selector of ['.thanks', '.thanks-kicker', '.drawer-badge']) {
      const colours = rule(selector).match(/rgb\([^)]*\)/g) ?? [];
      // The highlighter behind the badge is the marker token at 55%.
      expect(
        colours.filter((colour) => colour !== 'rgb(255 229 102 / 0.55)'),
        selector,
      ).toEqual([]);
    }
    expect(rule('.thanks-kicker')).toContain('color: var(--color-ink-soft)');
  });

  it('puts the donation panel under the same lamp as every sheet', () => {
    expect(rule('.sheet')).toContain('box-shadow: var(--sheet-shadow)');
    expect(rule('.donate-panel')).toContain('box-shadow: var(--sheet-shadow)');
  });
});

describe('the motion scale', () => {
  it('is no slower than 560ms, and the entrance animations are no longer than half a second', () => {
    const own = tokens(css);
    for (const name of ['--dur-tick', '--dur-fast', '--dur-base', '--dur-slow']) {
      expect(milliseconds(own.get(name) ?? '9999ms'), name).toBeLessThanOrEqual(560);
    }
    const animations = [...own.entries()].filter(([name]) => name.startsWith('--animate-'));
    expect(animations.length).toBeGreaterThan(0);
    for (const [name, value] of animations) {
      const duration = /\s(\d+ms)\s/.exec(value)?.[1];
      expect(duration, name).toBeDefined();
      expect(milliseconds(duration ?? '9999ms'), name).toBeLessThanOrEqual(500);
      expect(value, name).not.toContain('infinite');
    }
  });

  it('has one spring: a spring curve with a cubic-bezier overshoot as the fallback', () => {
    expect(css).toMatch(/--ease-spring:\s*cubic-bezier\(0\.34, 1\.56, 0\.64, 1\)/);
    expect(css.match(/--ease-spring:\s*linear\(/g)).toHaveLength(1);
  });
});

describe('reduced motion', () => {
  const media = css.indexOf('@media (prefers-reduced-motion: reduce) {');
  const normalise = (text: string) =>
    text
      .replaceAll('html:not([data-motion="on"])', 'ROOT')
      .replaceAll('html[data-motion="off"]', 'ROOT')
      .replaceAll(/^ {2}/gm, '')
      .replaceAll(/\s+/g, ' ')
      .trim();

  it('turns motion off through two blocks that hold identical rules: the system request and the visitor’s own off', () => {
    const mediaBody = css.slice(
      media + '@media (prefers-reduced-motion: reduce) {'.length,
      css.indexOf('\n}\n', media),
    );
    const offBody = css.slice(css.indexOf('html[data-motion="off"] {', media));
    expect(normalise(offBody)).toBe(normalise(mediaBody));
    expect(normalise(mediaBody)).toContain('animation-duration: 0.01ms');
    expect(normalise(mediaBody)).toContain('transition-duration: 0.01ms');
  });

  it('flattens animation and transition exactly as the landing page does', () => {
    const reset = (source: string) => {
      const block = /html:not\(\[data-motion="on"\]\) \*,[\s\S]*?\n {2}\}/.exec(source)?.[0] ?? '';
      return normalise(block);
    };
    expect(reset(css)).not.toBe('');
    expect(reset(css)).toBe(reset(landingCss));
  });

  it('never zeroes motion unconditionally, and lets a visitor who chose "on" override the system', () => {
    expect(css.slice(0, media)).not.toContain('0.01ms');
    expect(css.slice(media)).toContain('html:not([data-motion="on"])');
  });

  it('applies the same motion rule as the landing page to every input', () => {
    const choices: (MotionChoice | null)[] = [null, 'on', 'off'];
    for (const choice of choices) {
      for (const system of [true, false]) {
        expect(isMotionReduced(choice, system), `${choice} ${system}`).toBe(landingIsMotionReduced(choice, system));
      }
    }
    for (const raw of [null, 'on', 'off', 'ON', '', 'true', '{"x":1}'])
      expect(parseMotionChoice(raw)).toBe(landingParse(raw));
  });
});
