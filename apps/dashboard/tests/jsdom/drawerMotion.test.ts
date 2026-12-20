import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MIN_HEIGHT, MIN_WIDTH, OPEN_SETTLE_MS } from '~/lib/cabinet';

/**
 * The drawer's opening motion is a transition on `::details-content`, and that pseudo-element is the one thing the
 * page's shared reduced-motion reset does not reach. It is a stylesheet fact, so it is held by reading the stylesheet.
 */

// A path from the module's own location, as a string: the jsdom `URL` class is not the one `fileURLToPath` wants.
const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../src/styles/app.css'), 'utf8');

describe('the drawer’s own motion', () => {
  it('opens with a height transition on the content box, and nothing slower than the page’s own scale', () => {
    const rule = /\.drawer::details-content \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('block-size var(--dur-base)');
    expect(rule).not.toMatch(/\d{4,}ms/);
  });

  it('holds still for a visitor who asked for less motion, which the universal reset cannot reach', () => {
    // ::details-content is not matched by *, *::before or *::after, so the shared reset leaves the drawer animating.
    // A browser measurement (the animation ran under prefers-reduced-motion) is what found this.
    const media = css.indexOf('@media (prefers-reduced-motion: reduce) {');
    const second = css.indexOf('@media (prefers-reduced-motion: reduce) {', media + 10);
    const off = css.indexOf('html[data-motion="off"] {', media);
    const system = css.indexOf('html:not([data-motion="on"]) .drawer::details-content', second);
    const own = css.indexOf('html[data-motion="off"] .drawer::details-content');
    expect(second).toBeGreaterThan(media);
    expect(system).toBeGreaterThan(second);
    expect(own).toBeGreaterThan(system);
    // Between the two shared reset blocks, because theme.test.ts compares everything from the "off" block on.
    expect(own).toBeLessThan(off);
    expect(css.slice(system, own)).toContain('transition-duration: 0.01ms');
    expect(css.slice(own, off)).toContain('transition-duration: 0.01ms');
  });
});

describe('the cabinet’s box', () => {
  it('is shown from the same width and height the scene is allowed to start at', () => {
    // MIN_WIDTH and MIN_HEIGHT are in pixels and the stylesheet in rem; a page that starts the scene where the box is still
    // hidden draws into nothing, and the other way round reserves an empty column.
    const match =
      /@media \(min-width: ([\d.]+)rem\) and \(min-height: ([\d.]+)rem\) \{\s*\.cabinet\[data-cabinet="pending"\]/.exec(
        css,
      );
    expect(Number(match?.[1]) * 16).toBe(MIN_WIDTH);
    expect(Number(match?.[2]) * 16).toBe(MIN_HEIGHT);
  });

  it('is fixed beside the 44rem sheet and takes no room in the page', () => {
    const block =
      /\.cabinet\[data-cabinet="pending"\],\s*\.cabinet\[data-cabinet="live"\] \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(block).toContain('position: fixed;');
    expect(block).toContain('(100vw - 44rem) / 2');
    // Every place the box works out the gutter uses the sheet's width, so none can drift from the others.
    const widths = [...block.matchAll(/100vw - ([\d.]+)rem/g)].map((found) => found[1]);
    expect(widths.length).toBeGreaterThanOrEqual(2);
    expect(new Set(widths)).toEqual(new Set(['44']));
    // The sheet's column in ConnectPage is `max-w-[44rem]`; a gutter computed from another width would overlap it.
    expect(
      readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../src/components/ConnectPage.tsx'), 'utf8'),
    ).toContain('max-w-[44rem]');
  });

  it('takes no room unless it is pending or live', () => {
    expect(/\.cabinet \{\s*display: none;/.test(css)).toBe(true);
    expect(css).not.toMatch(
      /\.cabinet\[data-cabinet="(?:reduced-motion|no-webgl2|narrow|short|load-failed|context-lost)"\]/,
    );
  });

  it('marks the real tab that a cabinet drawer stands for', () => {
    expect(css).toMatch(/\.drawer\[data-cabinet-hover\] > \.drawer-tab \{/);
  });
});

describe('going to a section', () => {
  it('keeps a drawer clear of the window edge when the cabinet scrolls it to the top', () => {
    const block = /\.drawer \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(block).toMatch(/scroll-margin-top: [\d.]+rem;/);
  });

  it('waits at least as long as the drawer takes to open before scrolling a second time', () => {
    const base = Number(/--dur-base: (\d+)ms;/.exec(css)?.[1]);
    expect(base).toBeGreaterThan(0);
    expect(OPEN_SETTLE_MS).toBeGreaterThan(base);
    // ...and not so long that the second scroll feels like a separate event.
    expect(OPEN_SETTLE_MS).toBeLessThanOrEqual(base * 2);
    expect(/\.drawer::details-content \{[^}]*block-size var\(--dur-base\)/.test(css)).toBe(true);
  });
});
