import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SignInLink } from '~/components/SignInLink';
import { SIGN_IN_URL, SITE_DESCRIPTION } from '~/content/site';

const CORE_DASHBOARD = fileURLToPath(new URL('../../../packages/core/src/dashboard.ts', import.meta.url));
const SRC = fileURLToPath(new URL('../src', import.meta.url));

/** The dashboard origin the Workers trust, read from the one file that declares it. */
function trustedDashboardOrigin(): string {
  const found = readFileSync(CORE_DASHBOARD, 'utf8').match(/export const DASHBOARD_ORIGIN = '([^']+)'/);
  if (found?.[1] === undefined)
    throw new Error('DASHBOARD_ORIGIN is no longer declared in packages/core/src/dashboard.ts');
  return found[1];
}

/** Every .ts and .tsx file under src, as [relative path, text]. */
function sources(directory: string = SRC, prefix = ''): [string, string][] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) return sources(`${directory}/${entry.name}`, `${relative}/`);
    return /\.tsx?$/.test(entry.name) ? [[relative, readFileSync(`${directory}/${entry.name}`, 'utf8')]] : [];
  });
}

describe('the call to action', () => {
  it('goes to the dashboard origin the Workers trust, over https', () => {
    const url = new URL(SIGN_IN_URL);
    expect(url.protocol).toBe('https:');
    expect(url.origin).toBe(trustedDashboardOrigin());
  });

  it.each(['hero', 'closing'] as const)('is one plain link to the sign-in in the %s, with no form field', (variant) => {
    const markup = renderToStaticMarkup(<SignInLink variant={variant} />);
    expect(markup.match(/<a /g)).toHaveLength(1);
    expect(markup).toContain(`href="${SIGN_IN_URL}"`);
    expect(markup).toContain('Sign in with Google');
    expect(markup).not.toMatch(/<form|<input|<button/);
  });

  it('says it is not open to everyone, and says an assistant can use a connected library now', () => {
    const text = renderToStaticMarkup(<SignInLink variant="hero" />).replace(/<[^>]*>/g, ' ');
    expect(text).toMatch(/Not open to everyone yet/);
    expect(text).toMatch(/add it to your assistant now/);
    expect(text).not.toMatch(/once the service opens/);
  });

  it('is what both places on the homepage render', () => {
    const files = Object.fromEntries(sources());
    expect(files['components/Hero.tsx']).toContain('<SignInLink variant="hero" />');
    expect(files['components/Submit.tsx']).toContain('<SignInLink variant="closing" />');
  });
});

describe('the interest list is gone, not hidden', () => {
  it('leaves no email field and no mention of a list anywhere in the page source', () => {
    // A form is not forbidden: the safety demo has one. An address field is what collected addresses.
    for (const [path, text] of sources()) {
      expect(text, path).not.toMatch(/INTEREST_LIST|interest[- ]list|InterestForm|submitInterest/i);
      expect(text, path).not.toMatch(/type="email"|autoComplete="email"/);
    }
  });

  it('no longer invites the share card to join a list', () => {
    expect(SITE_DESCRIPTION).not.toMatch(/interest list|join the list/i);
    expect(SITE_DESCRIPTION).toMatch(/sign in with Google/i);
  });
});
