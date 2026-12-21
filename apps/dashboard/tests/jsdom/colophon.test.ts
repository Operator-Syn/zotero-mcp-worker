import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The donation button is fixed to the window's bottom right and the foot of the page holds the motion switch at its
 * right end, so on a page scrolled to its end the two wanted the same square: the button covered the switch's label
 * (owner, 2026-12-22: "at the bottom most of the page the fab covers a setting fix this layout overlap").
 *
 * A `fixed` element cannot be pushed by the document, so the document has to keep out of its way, and the number it
 * keeps out of the way by is the very inset the button is placed with. That is a stylesheet fact with two rules on
 * either side of it, so it is held by reading the stylesheet: one number, and the footer deriving its reserve from it.
 */

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, '../../src/styles/app.css'), 'utf8');
const colophon = readFileSync(resolve(here, '../../src/components/Colophon.tsx'), 'utf8');

describe('the foot of the page and the donation button', () => {
  it('takes the button’s stand-off from the root, so one number places both', () => {
    const root = /:root \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(root).toContain('--donate-inset');

    // And the button does not define it again: a second copy is a copy that drifts.
    const fab = /\.donate-fab \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(fab).not.toContain('--donate-inset:');
    expect(fab).toContain('right: max(var(--donate-inset)');
    expect(fab).toContain('bottom: max(var(--donate-inset)');
  });

  it('reserves the corner the button stands in, from that same inset, plus the button and a gap', () => {
    const rule = /\.colophon \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('padding-bottom: calc(');
    expect(rule).toContain('var(--donate-inset)');
    // The inset alone is not enough: the button stands off the corner and is then that tall again.
    expect(rule).toMatch(/\+\s*4\.5rem/);
  });

  it('puts the reserve on the footer element, which no longer carries a bottom padding of its own', () => {
    expect(colophon).toContain('className="colophon ');
    // A Tailwind pb-* here would win or lose against the rule by source order, which is not a thing to leave to luck.
    expect(colophon).not.toMatch(/className="[^"]*\bpb-\d/);
  });
});
