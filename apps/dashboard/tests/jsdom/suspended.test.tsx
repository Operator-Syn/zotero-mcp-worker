import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectPage } from '~/components/ConnectPage';
import { createConnectApi } from '~/lib/api';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/** Issue #111: a paused account is told so, in the server's words, and shown nothing that needs a working key. */

const MCP = PRODUCTION_ORIGINS.mcp;
const REASON = "This account's access is paused. Reply to your invitation email and we will look at it.";

const SUSPENDED = {
  connected: true,
  suspended: true,
  suspendedAt: '2026-12-21T02:11:00.000Z',
  reason: REASON,
  permissions: null,
  libraries: [],
};
const CONNECTED = {
  connected: true,
  suspended: false,
  zoteroUserId: '12345',
  permissions: {
    user: { library: true, write: false, files: true, notes: true },
    groups: { all: { library: true, write: false } },
  },
  libraries: [{ type: 'user', id: '12345', name: 'Reader', permissions: { library: true, write: false } }],
};

function page(state: unknown) {
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === '/connect/state') return Response.json(state);
    if (path === '/connect/usage') {
      return Response.json({
        limit: 20000,
        used: 10,
        readCalls: 10,
        pages: 0,
        remaining: 19990,
        pagesRemaining: 999,
        resetAt: '2026-12-22T00:00:00.000Z',
        boostUntil: null,
      });
    }
    if (path === '/connect/tokens') return Response.json({ connected: true, tokens: [], limit: 5 });
    throw new Error(`unexpected call: ${path}`);
  });
  const view = render(
    <ConnectPage
      api={createConnectApi(MCP, stub as unknown as typeof fetch)}
      signInHref={signInUrl(PRODUCTION_ORIGINS)}
      mcpAddress={mcpEndpoint(PRODUCTION_ORIGINS)}
    />,
  );
  return { stub, view };
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('a suspended account', () => {
  it('shows the server reason, no key prompt, no meter, and never asks for usage', async () => {
    const { stub, view } = page(SUSPENDED);
    expect(await screen.findByText(REASON)).toBeTruthy();
    expect(screen.queryByLabelText('Zotero API key')).toBeNull();
    expect(screen.queryByText(/paste a zotero api key/i)).toBeNull();
    expect(view.container.querySelector('progress')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    const paths = stub.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths).not.toContain('/connect/usage');
  });

  it('carries an operator note word for word', async () => {
    page({ ...SUSPENDED, reason: 'Your invitation was for the spring cohort.' });
    expect(await screen.findByText('Your invitation was for the spring cohort.')).toBeTruthy();
  });
});

describe('an account that is not suspended', () => {
  it('shows the meter and none of the paused wording', async () => {
    const { view } = page(CONNECTED);
    await waitFor(() => expect(view.container.querySelector('progress')).not.toBeNull());
    expect(screen.queryByText(REASON)).toBeNull();
    expect(screen.queryByText('Your access is paused')).toBeNull();
  });

  it('shows the connect prompt when no key is stored', async () => {
    page({ connected: false, suspended: false, permissions: null, libraries: [] });
    expect(await screen.findByLabelText('Zotero API key')).toBeTruthy();
    expect(screen.queryByText('Your access is paused')).toBeNull();
  });
});
