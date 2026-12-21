import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectPage } from '~/components/ConnectPage';
import { FILE_COPY_DAYS, LANDING_URL } from '~/content/site';
import { createConnectApi } from '~/lib/api';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * What a person is told before the key field, and what an account that is not in the beta sees instead of it. The page
 * is rendered with the real client against one stubbed `fetch`, so the fixtures are the routes' own JSON and a test
 * that passes here passes on the wire.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const KEY = 'Zk9Qm2Xr7Lp4Vt8Nc3Hb6W';
const PRIVACY = `${LANDING_URL}privacy`;

/** The two answers `/connect/state` gives a signed-in account, differing only in admission. */
const NO_KEY = { connected: false, permissions: null, libraries: [] };
const NOT_ADMITTED = { connected: false, admitted: false, permissions: null, libraries: [] };
// Kept on purpose: an old server's claim, which the page must ignore.

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly init: RequestInit;
}

type Route = () => Response | Promise<Response>;

function renderPage(routes: Partial<Record<string, Route>>) {
  const sent: Sent[] = [];
  const table = new Map<string, Route>(
    Object.entries(routes).flatMap(([name, route]) => (route === undefined ? [] : [[name, route] as const])),
  );
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { method: init?.method ?? 'GET', path: new URL(String(input)).pathname, init: init ?? {} };
    sent.push(call);
    const route = table.get(`${call.method} ${call.path}`);
    if (route === undefined) throw new Error(`unexpected call: ${call.method} ${call.path}`);
    return await route();
  });
  const count = (name: string) => sent.filter((call) => `${call.method} ${call.path}` === name).length;
  const { container } = render(
    createElement(ConnectPage, {
      api: createConnectApi(MCP, stub as unknown as typeof fetch),
      signInHref: signInUrl(PRODUCTION_ORIGINS),
      mcpAddress: mcpEndpoint(PRODUCTION_ORIGINS),
    }),
  );
  return { container, count };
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

describe('1. the telling comes before the key field', () => {
  it('is in the document, with the four facts and the policy link, before anything is submitted', async () => {
    const { count } = renderPage({ 'GET /connect/state': () => Response.json(NO_KEY) });
    await screen.findByLabelText('Zotero API key');

    const section = screen.getByRole('heading', { name: 'What Eisora stores' }).closest('section');
    expect(section).not.toBeNull();
    const telling = within(section as HTMLElement);

    expect(telling.getByText(/Your Zotero API key, encrypted\./)).toBeTruthy();
    expect(telling.getByText(/never shows it back to you/)).toBeTruthy();
    expect(telling.getByText(/The permissions the key carries/)).toBeTruthy();
    expect(telling.getByText(/Your email address, from Google sign-in/)).toBeTruthy();
    expect(telling.getByText(new RegExp(`deleted ${FILE_COPY_DAYS} days after they are made`))).toBeTruthy();
    expect(telling.getByText(/including after you disconnect/)).toBeTruthy();

    const policy = telling.getByRole('link', { name: 'privacy policy' });
    expect(policy.getAttribute('href')).toBe(PRIVACY);

    // Nothing was pasted or submitted to get here.
    expect(count('POST /connect/key')).toBe(0);
  });

  it('writes the number once, from the constant the policy is written from', async () => {
    renderPage({ 'GET /connect/state': () => Response.json(NO_KEY) });
    await screen.findByLabelText('Zotero API key');

    const text = document.body.textContent ?? '';
    const mentions = text.match(new RegExp(`\\b${FILE_COPY_DAYS}\\b`, 'g')) ?? [];
    expect(mentions).toHaveLength(1);
    expect(text).toContain(`${FILE_COPY_DAYS} days`);
  });
});

describe('2. the beta is open', () => {
  it('shows the form to a signed-in account whatever an old server says about admission', async () => {
    // A server that still sends `admitted: false` is one this page has outlived: the state route decides, the field
    // does not, and there is no waiting copy left to show for it.
    const { container } = renderPage({ 'GET /connect/state': () => Response.json(NOT_ADMITTED) });

    await screen.findByLabelText('Zotero API key');
    expect(screen.getByRole('button', { name: 'Connect this key' })).toBeTruthy();

    const text = document.body.textContent ?? '';
    expect(text).not.toContain('Waiting for the beta');
    expect(text).not.toContain('not in the beta');
    expect(text).not.toContain('We will email you');
    expect(container.querySelector('form')).not.toBeNull();
  });

  it('shows a 403 from the paste as the server wrote it, and keeps the field', async () => {
    renderPage({
      'GET /connect/state': () => Response.json(NO_KEY),
      'POST /connect/key': () => Response.json({ error: 'That key belongs to another account.' }, { status: 403 }),
    });

    await userEvent.type(await screen.findByLabelText('Zotero API key'), KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Connect this key' }));

    await screen.findByText('That key belongs to another account.');
    // A refusal is not a move to another page: the person is still where they can correct the key.
    expect(screen.getByLabelText('Zotero API key')).toBeTruthy();
  });
});

describe('3. signed in and admitted', () => {
  it('still shows the form and the telling', async () => {
    renderPage({ 'GET /connect/state': () => Response.json({ ...NO_KEY, admitted: true }) });
    await screen.findByLabelText('Zotero API key');

    expect(screen.getByRole('heading', { name: 'What Eisora stores' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect this key' })).toBeTruthy();
  });
});

describe('the retention number', () => {
  afterEach(() => {
    vi.doUnmock('~/content/site');
    vi.resetModules();
  });

  /**
   * The page must take the number from the constant, not type it. A literal `7` renders identically to
   * `{FILE_COPY_DAYS}` at today's value, so the only way to catch drift is to hand the page a different
   * constant and watch it follow — otherwise a change to the policy's number would leave this page
   * claiming the old one, which is a false statement about how long a copy is kept.
   */
  it('follows the constant it is given, rather than a number typed into the sentence', async () => {
    vi.resetModules();
    vi.doMock('~/content/site', async () => {
      const actual = await vi.importActual<Record<string, unknown>>('~/content/site');
      return { ...actual, FILE_COPY_DAYS: 21 };
    });
    const { ConnectPage: Fresh } = await import('~/components/ConnectPage');
    const stub = vi.fn(async () => Response.json(NO_KEY));
    render(
      createElement(Fresh, {
        api: createConnectApi(MCP, stub as unknown as typeof fetch),
        signInHref: signInUrl(PRODUCTION_ORIGINS),
        mcpAddress: mcpEndpoint(PRODUCTION_ORIGINS),
      }),
    );
    expect(await screen.findByText(/deleted 21 days after they are made/)).toBeTruthy();
    expect(screen.queryByText(/deleted 7 days after they are made/)).toBeNull();
  });
});
