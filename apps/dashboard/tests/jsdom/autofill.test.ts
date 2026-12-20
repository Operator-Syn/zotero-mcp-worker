import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** The stylesheet as text; both apps carry the same rule, and the dashboard's test reads its own copy. */
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const css = readFileSync(here('../../src/styles/app.css'), 'utf8');

/** Everything after the last `@layer name { ... }` block closes: the only place a rule can beat Tailwind's utilities. */
function unlayeredTail(source: string): { readonly layerEnd: number; readonly tail: string } {
  const blocks = [...source.matchAll(/@layer\s+[\w-]+\s*\{/g)];
  const last = blocks.at(-1);
  if (last === undefined) throw new Error('the stylesheet has no @layer block');
  let depth = 0;
  for (let i = last.index + last[0].length - 1; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return { layerEnd: i + 1, tail: source.slice(i + 1) };
  }
  throw new Error('the last @layer block never closes');
}

describe('an autofilled field keeps the paper behind it', () => {
  const { layerEnd, tail } = unlayeredTail(css);

  it('delays the browser colour for longer than a page lives, on every autofill state', () => {
    for (const state of ['', ':hover', ':focus', ':active']) expect(tail).toContain(`input:-webkit-autofill${state}`);
    expect(tail).toMatch(/transition:\s*background-color\s+5000s\s+ease-in-out\s+0s/);
  });

  it('keeps the text and the caret in ink, in the rule the browser colour comes from', () => {
    // Read inside that rule alone: the :autofill rule below also sets the text colour, so a search of the whole tail
    // would stay green after this one lost it.
    const vendorRule = tail.slice(
      tail.indexOf('input:-webkit-autofill,'),
      tail.indexOf('}', tail.indexOf('input:-webkit-autofill,')),
    );
    expect(vendorRule).toMatch(/-webkit-text-fill-color:\s*var\(--color-ink\)/);
    expect(vendorRule).toMatch(/caret-color:\s*var\(--color-ink\)/);
  });

  it('is outside every @layer, because the transition-colors utility would beat it in a layer', () => {
    expect(css.indexOf('input:-webkit-autofill')).toBeGreaterThanOrEqual(layerEnd);
    expect(css.slice(0, layerEnd)).not.toContain('-webkit-autofill');
  });

  it('gives the standard :autofill its own rule, so one unknown pseudo-class cannot void the other', () => {
    expect(tail).toMatch(/input:autofill\s*\{[^}]*background-color:\s*transparent/);
    expect(tail).not.toMatch(/-webkit-autofill[^{]*,\s*input:autofill/);
  });
});
