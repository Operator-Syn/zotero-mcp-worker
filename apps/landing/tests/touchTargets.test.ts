import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const css = read('../src/styles/app.css');

/** The body of the first rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`no rule for ${selector}`);
  return css.slice(start, css.indexOf('}', start));
}

describe('what a finger or a mouse can hit is at least 44px (2.75rem) tall', () => {
  it('holds every folder tab (masthead, legal contents, tool filters) to 2.75rem, active or not', () => {
    expect(rule('.folder-tab')).toMatch(/min-height:\s*2\.75rem/);
    const active = /\.folder-tab\[aria-pressed="true"\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    // The active tab stands taller, never shorter.
    const height = /min-height:\s*([\d.]+)rem/.exec(active)?.[1];
    expect(Number(height)).toBeGreaterThanOrEqual(2.75);
  });

  it('lets the tab class set its own box: no competing display utility on a tab', () => {
    for (const file of ['Masthead.tsx', 'LegalPage.tsx', 'ToolsCited.tsx']) {
      expect(read(`../src/components/${file}`)).not.toMatch(/folder-tab[^"]*inline-block/);
    }
  });

  it('holds the library suggestions to 2.75rem with a mouse as well as a finger', () => {
    const source = read('../src/components/LibraryDemo.tsx');
    const button =
      /<button[^>]*onClick=\{\(\) => setSelector\(suggestion\)\}[^>]*className="([^"]*)"/s.exec(source)?.[1] ?? '';
    expect(button).toMatch(/(^|\s)min-h-11(\s|$)/);
    expect(button).not.toContain('pointer-coarse:min-h-11');
  });
});
