import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectPage } from '~/components/ConnectPage';
import { Drawer } from '~/components/Drawer';
import { createConnectApi } from '~/lib/api';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * The connected view as a filing cabinet: every panel a native drawer, the answer a person came for readable on the
 * closed tab, one drawer open to start, and nothing that only works with script.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const ADDRESS = mcpEndpoint(PRODUCTION_ORIGINS);
const SECRET = 'zmcp_QmZ4Xr7Lp2Vt8Nc3Hb6WkAAAAAAAAAAAAAAAAAAAAAAA';
const DRAWERS = ['usage', 'tokens', 'next', 'grants', 'libraries'] as const;

const CONNECTED = {
  connected: true,
  zoteroUserId: '12345',
  permissions: { user: { library: true, write: false, files: true, notes: true }, groups: {} },
  libraries: [
    { type: 'user', id: '12345', name: 'Reader', permissions: { library: true, write: false } },
    { type: 'group', id: '98765', name: 'Shared Lab', permissions: { library: true, write: true } },
  ],
};

function usage(over: Record<string, unknown> = {}) {
  return Response.json({
    limit: 10000,
    used: 3800,
    readCalls: 38,
    pages: 0,
    remaining: 6200,
    pagesRemaining: 310,
    resetAt: new Date(Date.now() + 3 * 3_600_000 + 12 * 60_000).toISOString(),
    boostUntil: null,
    ...over,
  });
}

function page(
  tokens: unknown[] = [
    { id: 'a'.repeat(16), label: 'Claude Desktop', createdAt: '2026-12-20T10:00:00.000Z', lastUsedAt: null },
  ],
) {
  const sent: string[] = [];
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    sent.push(`${init?.method ?? 'GET'} ${path}`);
    if (path === '/connect/state') return Response.json(CONNECTED);
    if (path === '/connect/usage') return usage();
    if (path === '/connect/tokens') return Response.json({ connected: true, limit: 5, tokens });
    if (path === '/connect/tokens/create')
      return Response.json(
        { id: 'b'.repeat(16), label: 'Hermes', createdAt: '2026-12-21T10:00:00.000Z', lastUsedAt: null, token: SECRET },
        { status: 201 },
      );
    throw new Error(`unexpected call: ${path}`);
  });
  const api = createConnectApi(MCP, fetchStub as unknown as typeof fetch);
  render(<ConnectPage api={api} signInHref={signInUrl(PRODUCTION_ORIGINS)} mcpAddress={ADDRESS} />);
  return { sent };
}

const drawer = (id: string) => {
  const element = document.getElementById(`drawer-${id}`);
  if (!(element instanceof HTMLDetailsElement)) throw new Error(`no drawer ${id}`);
  return element;
};
const tab = (id: string) => within(drawer(id)).getByRole('heading').closest('summary') as HTMLElement;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the cabinet', () => {
  it('makes every panel a native drawer, and opens only the allowance to start', async () => {
    page();
    await screen.findByText(/used · resets in/);

    for (const id of DRAWERS) expect(drawer(id).tagName, id).toBe('DETAILS');
    expect(DRAWERS.filter((id) => drawer(id).open)).toEqual(['usage']);
  });

  it('puts the heading inside the summary, and labels each panel’s region by it', async () => {
    page();
    await screen.findByText(/used · resets in/);

    for (const id of DRAWERS) {
      const heading = within(drawer(id)).getByRole('heading', { level: 2 });
      expect(heading.parentElement?.tagName, id).toBe('SUMMARY');
      expect(heading.id).toBe(`${id}-title`);
    }
    for (const name of ['what this key may do', 'libraries it reaches', 'what to do next']) {
      expect(screen.getByRole('region', { name }), name).toBeTruthy();
    }
  });

  it('says the answer on the closed tab, so nothing has to be opened to learn it', async () => {
    page();

    expect((await screen.findByText(/38% used · resets in 3h/)).closest('summary')).toBe(tab('usage'));
    expect(await within(tab('tokens')).findByText('1 of 5 tokens')).toBeTruthy();
    expect(within(tab('grants')).getByText('Read only')).toBeTruthy();
    expect(within(tab('libraries')).getByText('2 libraries')).toBeTruthy();
    expect(within(tab('next')).getByText('The address, then four steps')).toBeTruthy();
  });

  it('opens and closes by its tab, and one opening does not close another', async () => {
    page();
    await screen.findByText(/used · resets in/);

    await userEvent.click(tab('grants'));
    await userEvent.click(tab('libraries'));
    expect(drawer('grants').open).toBe(true);
    expect(drawer('libraries').open).toBe(true);
    expect(drawer('usage').open).toBe(true);

    await userEvent.click(tab('grants'));
    expect(drawer('grants').open).toBe(false);
    expect(drawer('libraries').open).toBe(true);
  });

  it('leaves the tab to the browser: it takes focus, and nothing here intercepts the key that opens it', async () => {
    page();
    await screen.findByText(/used · resets in/);

    // jsdom does not turn Enter or Space on a <summary> into a click, and every real browser does, so what can be held
    // here is that the tab is the first child of its <details>, takes focus, and has no handler of ours that could
    // swallow the key. The real keystroke is checked in a browser (docs and the pull request say so).
    for (const id of DRAWERS) {
      const summary = tab(id);
      expect(summary, id).toBe(drawer(id).firstElementChild);
      summary.focus();
      expect(document.activeElement, id).toBe(summary);
      expect(summary.getAttribute('tabindex'), id).toBeNull();
      expect(summary.hasAttribute('onkeydown'), id).toBe(false);
    }
  });

  it('keeps the answer current while the drawer is shut', async () => {
    page();
    await screen.findByText(/38% used/);
    await userEvent.click(tab('usage'));

    expect(drawer('usage').open).toBe(false);
    expect(screen.getByText(/38% used/)).toBeTruthy();
  });
});

describe('a token on show is forgotten when its drawer is shut', () => {
  it('removes the secret from the page when the person walks away from it', async () => {
    page([]);
    await screen.findByText(/used · resets in/);
    await userEvent.click(tab('tokens'));
    await userEvent.type(await screen.findByLabelText('Name for a new token'), 'Hermes');
    await userEvent.click(screen.getByRole('button', { name: 'Make a token' }));
    await screen.findByRole('group', { name: /Copy this token now/ });
    expect(document.body.innerHTML).toContain(SECRET);

    await userEvent.click(tab('tokens'));

    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(screen.queryByRole('group', { name: /Copy this token now/ })).toBeNull();
    // The token it made is still listed, by label, as it should be.
    expect(within(tab('tokens')).getByText('1 of 5 tokens')).toBeTruthy();
  });
});

describe('without script', () => {
  it('renders a drawer as a details element with its summary and its content already in the markup', () => {
    const html = renderToString(
      <Drawer id="demo" title="a drawer" summary="the answer" defaultOpen>
        <p>the contents</p>
      </Drawer>,
    );

    expect(html).toMatch(/^<details[^>]* id="drawer-demo"[^>]* open=""/);
    expect(html).toContain('<summary');
    expect(html).toContain('the answer');
    expect(html).toContain('the contents');
    expect(html).not.toContain('style=');
  });

  it('renders a shut drawer without the open attribute', () => {
    const html = renderToString(
      <Drawer id="demo" title="a drawer" summary="the answer">
        <p>the contents</p>
      </Drawer>,
    );
    expect(html).not.toMatch(/ open[ =>]/);
  });
});

describe('markup the CSP allows', () => {
  it('carries no inline style attribute anywhere in the connected view', async () => {
    const { sent } = page();
    await screen.findByText(/used · resets in/);

    expect(document.querySelectorAll('[style]')).toHaveLength(0);
    expect(sent).toContain('GET /connect/tokens');
  });
});
