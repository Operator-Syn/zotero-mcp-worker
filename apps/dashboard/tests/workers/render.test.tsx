import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ConnectPage } from '~/components/ConnectPage';
import { createConnectApi } from '~/lib/api';
import { NO_SCRIPT_CSS } from '~/lib/noScript';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * The page as the Worker serves it, rendered in workerd before any script runs. This is all a visitor with script off
 * gets, and what the browser hydrates against.
 */

function neverCalled(): Promise<Response> {
  throw new Error('the server render must not call the API');
}

const html = renderToString(
  <ConnectPage
    api={createConnectApi(PRODUCTION_ORIGINS.mcp, neverCalled)}
    signInHref={signInUrl(PRODUCTION_ORIGINS)}
    mcpAddress={mcpEndpoint(PRODUCTION_ORIGINS)}
  />,
);

describe('the server render', () => {
  it('holds no form and no field, so no key can be submitted before the script has taken over', () => {
    expect(html).not.toContain('<form');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('type="password"');
  });

  it('does not decide who is signed in: it says it is checking, and leaves the rest to the browser', () => {
    expect(html).toContain('Connect your Zotero library');
    expect(html).toContain('Checking whether you are signed in');
    expect(html).not.toContain('Disconnect');
  });

  it('keeps a plain sign-in link for a visitor with script off, and hides the line that would never resolve', () => {
    expect(html).toMatch(
      /<noscript>[\s\S]*href="https:\/\/auth\.syn-forge\.com\/connect\/signin\?return=[^"]+"[\s\S]*<\/noscript>/,
    );
    expect(html).toContain('data-needs-script');
    expect(NO_SCRIPT_CSS).toContain('[data-needs-script]');
  });
});
