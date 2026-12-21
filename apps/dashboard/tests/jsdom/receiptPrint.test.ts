import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Issue #170: jsdom has no print engine, so this asserts the rules from the source. What a print engine makes of them
 * (page breaks, whether it fits, whether a fixed element leaks onto the paper) is measured with a browser's printToPDF,
 * not assumed from this test.
 */
const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../src/styles/app.css'), 'utf8');

function printBlock(): string {
  const start = css.indexOf('@media print {');
  expect(start, 'app.css has no @media print block').toBeGreaterThan(-1);
  return css.slice(start, css.indexOf('\n}\n', start));
}

/** Every surface that must be gone from the paper. */
const HIDDEN = ['.cabinet', '.donate-fab', 'footer', '[role="switch"]', '.receipt-nav', '.receipt-print-button'];

describe('the print stylesheet', () => {
  it('removes every surface that is not the receipt, and sets the paper as a document', () => {
    const block = printBlock();
    const hiding = block.slice(0, block.indexOf('}', block.indexOf(HIDDEN[0] ?? '')));
    for (const selector of HIDDEN) expect(hiding, `${selector} survives printing`).toContain(selector);
    expect(hiding).toContain('display: none');
    expect(css).toMatch(/@page\s*\{[^}]*margin:\s*\S+/u);
    const paper = /\.receipt-paper\s*\{([^}]*)\}/u.exec(block)?.[1] ?? '';
    for (const rule of ['rotate: none', 'box-shadow: none', 'width: 100%', 'background: #fff']) {
      expect(paper, rule).toContain(rule);
    }
  });

  it('is one A4 sheet whose sizes are set in points, never in viewport units', () => {
    expect(css).toMatch(/@page\s*\{[^}]*size:\s*A4/u);
    const block = printBlock();
    expect(block).not.toMatch(/\d\s*vw|clamp\(/u);
    expect(/\.receipt-paper\s*\{([^}]*)\}/u.exec(block)?.[1] ?? '').toMatch(/height:\s*\d+mm/u);
    expect(block).toMatch(/\.receipt-amount\s*\{[^}]*font-size:\s*\d+pt/u);
  });
});
