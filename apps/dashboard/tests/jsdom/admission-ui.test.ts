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
const NO_KEY = { connected: false, admitted: true, permissions: null, libraries: [] };
const NOT_ADMITTED = { connected: false, admitted: false, permissions: null, libraries: [] };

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

describe('2. signed in, not in the beta', () => {
  it('says what is true in order, and shows no key field at all', async () => {
    const { container, count } = renderPage({ 'GET /connect/state': () => Response.json(NOT_ADMITTED) });

    await screen.findByText(/You are signed in\./);
    expect(screen.getByText(/This account is not in the beta yet\./)).toBeTruthy();
    expect(screen.getByText(/You have not given us a Zotero key, so nothing of your/)).toBeTruthy();
    // Not "nothing is stored": signing in already wrote the account row with the Google identifier and the email
    // the privacy policy says is kept, so that sentence would claim less storage than exists.
    expect(screen.queryByText(/Nothing is stored about you/)).toBeNull();
    expect(screen.getByText(/We will email you when it is\./)).toBeTruthy();

    expect(screen.queryByRole('textbox')).toBeNull();
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('form')).toBeNull();
    expect(screen.queryByLabelText('Zotero API key')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Connect this key' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'What Eisora stores' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    // The way out is still there.
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(count('GET /connect/state')).toBe(1);
  });

  it('turns a 403 not_admitted during the paste into the waiting state, not a form error', async () => {
    const { count } = renderPage({
      'GET /connect/state': () => Response.json(NO_KEY),
      'POST /connect/key': () =>
        Response.json(
          {
            error: 'Your account is not admitted to the beta yet. We will email you when it is.',
            code: 'not_admitted',
          },
          { status: 403 },
        ),
    });

    await userEvent.type(await screen.findByLabelText('Zotero API key'), KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Connect this key' }));

    await screen.findByText(/This account is not in the beta yet\./);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByLabelText('Zotero API key')).toBeNull();
    expect(count('POST /connect/key')).toBe(1);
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
