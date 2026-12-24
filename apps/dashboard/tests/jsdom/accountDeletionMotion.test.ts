import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Account deletion motion (issue #324): the Delete account control, its confirmation and the pending notice/Cancel
 * flow use the dashboard's motion scale, never a literal over 560ms, and hold still for a visitor who asked for less
 * through both the system request and the footer's MotionToggle off state.
 */

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, '../../src/styles/app.css'), 'utf8');
const accountDeletion = readFileSync(resolve(here, '../../src/components/AccountDeletion.tsx'), 'utf8');
const connectPage = readFileSync(resolve(here, '../../src/components/ConnectPage.tsx'), 'utf8');

const CLASSES = [
  '.delete-account-control',
  '.delete-account-confirm',
  '.delete-account-pending',
  '.delete-account-cancel',
];

describe('account deletion motion (issue #324)', () => {
  it('gives the control, confirmation and pending notice/Cancel flow motion in the page scale, with no duration over 560ms', () => {
    const blockStart = css.indexOf('* Account deletion (issue #324):');
    const blockEnd = css.indexOf('/* A rubber stamp striking the page. */', blockStart);
    expect(blockStart).toBeGreaterThan(-1);
    expect(blockEnd).toBeGreaterThan(blockStart);
    const motion = css.slice(blockStart, blockEnd);
    for (const name of [
      '.delete-account-control',
      '.delete-account-confirm',
      '.delete-account-pending',
      '.delete-account-cancel',
    ]) {
      expect(motion, name).toContain(name);
    }
    expect(motion).toContain('var(--dur-tick)');
    expect(motion).toContain('var(--dur-base)');
    expect(motion).toContain('var(--animate-rise)');
    expect(motion).toContain('var(--ease-spring)');
    // No literal duration above the 560ms slow end of the scale, and no looping animation.
    const literalMs = [...motion.matchAll(/(\d+)ms/g)].map((match) => Number(match[1]));
    for (const duration of literalMs) expect(duration, `${duration}ms`).toBeLessThanOrEqual(560);
    expect(motion).not.toContain('infinite');
    expect(motion).not.toContain('@keyframes');
    // The single spring token is the page's own, never a new curve.
    expect(motion.match(/--ease-spring:/g)).toBeNull();
  });

  it('gates every account-deletion animation behind prefers-reduced-motion and the footer MotionToggle off state', () => {
    const media = css.indexOf(
      '@media (prefers-reduced-motion: reduce) {',
      css.indexOf('html[data-motion="off"] .drawer::details-content'),
    );
    expect(media).toBeGreaterThan(-1);
    const systemEnd = css.indexOf('\n}\n', media);
    const systemBlock = css.slice(media, systemEnd);
    for (const selector of CLASSES) {
      expect(systemBlock, selector).toContain(`html:not([data-motion="on"]) ${selector}`);
    }
    expect(systemBlock).toContain('animation-duration: 0.01ms');
    expect(systemBlock).toContain('transition-duration: 0.01ms');

    const offStart = css.indexOf('html[data-motion="off"] .delete-account-control');
    const offEnd = css.indexOf('html[data-motion="off"] {', offStart);
    expect(offStart).toBeGreaterThan(media);
    const offBlock = css.slice(offStart, offEnd);
    for (const selector of CLASSES) expect(offBlock, selector).toContain(selector.replace('.', ''));
    expect(offBlock).toContain('animation-duration: 0.01ms');
    expect(offBlock).toContain('transition-duration: 0.01ms');
  });

  it('puts the motion classes on the elements themselves and adds no third-party motion or cabinet change', () => {
    expect(accountDeletion).toContain('delete-account-control');
    expect(accountDeletion).toContain('delete-account-confirm');
    expect(connectPage).toContain('delete-account-pending');
    expect(connectPage).toContain('delete-account-cancel');
    // No inline style attribute and no second three.js scene.
    expect(accountDeletion).not.toContain('style=');
    expect(connectPage).not.toContain('delete-account-style');
    expect(accountDeletion).not.toContain('three');
    expect(connectPage).not.toContain('three');
    expect(connectPage).toContain('className="animate-rise"');
  });
});
