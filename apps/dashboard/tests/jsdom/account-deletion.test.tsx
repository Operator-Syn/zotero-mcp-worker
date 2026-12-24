import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectPage } from '~/components/ConnectPage';
import { createConnectApi } from '~/lib/api';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * Account deletion on the Connect page (issue #324): the signed-in Delete account control and its explicit
 * confirmation, the pending-deletion notice with Cancel deletion, and the request and cancel calls going over the real
 * client. jsdom renders the page with a stubbed fetch router; nothing here reaches a Worker.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const SIGN_IN = signInUrl(PRODUCTION_ORIGINS);
const REQUESTED_AT = '2026-12-25T00:00:00.000Z';
const SCHEDULED_FOR = '2027-01-01T12:00:00.000Z';

const PERMISSIONS = {
  user: { library: true, write: false, files: true, notes: true },
  groups: { all: { library: true, write: false } },
};
const CONNECTED = {
  account: { email: 'reader@example.com' },
  connected: true,
  zoteroUserId: '12345',
  permissions: PERMISSIONS,
  libraries: [{ type: 'user', id: '12345', name: 'Reader', permissions: { library: true, write: false } }],
};
const PENDING = {
  account: { email: 'reader@example.com' },
  connected: false,
  pendingDeletion: true,
  requestedAt: REQUESTED_AT,
  scheduledFor: SCHEDULED_FOR,
  permissions: null,
  libraries: [],
};
const NO_KEY = {
  account: { email: 'reader@example.com' },
  connected: false,
  permissions: null,
  libraries: [],
};
const USAGE = {
  limit: 10000,
  used: 0,
  readCalls: 0,
  pages: 0,
  remaining: 10000,
  pagesRemaining: 500,
  resetAt: '2099-01-01T00:00:00.000Z',
  boostUntil: null,
};
const NO_TOKENS = { connected: true, tokens: [], limit: 5 };

type Handler = (call: Call) => Response | Promise<Response>;
interface Call {
  method: string;
  path: string;
  init: RequestInit;
}

function stubApi(routes: Record<string, Handler | Handler[]>) {
  const sent: Call[] = [];
  const queues = new Map<string, Handler[]>();
  for (const [name, handler] of Object.entries({
    'GET /connect/usage': (() => Response.json(USAGE)) as Handler,
    'GET /connect/tokens': (() => Response.json(NO_TOKENS)) as Handler,
    ...routes,
  })) {
    if (handler !== undefined) queues.set(name, Array.isArray(handler) ? [...handler] : [handler]);
  }
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = new URL(String(input)).pathname;
    const call = { method, path, init: init ?? {} };
    sent.push(call);
    const queue = queues.get(`${method} ${path}`);
    const handler = queue && (queue.length > 1 ? queue.shift() : queue[0]);
    if (handler === undefined) throw new Error(`unexpected call: ${method} ${path}`);
    return handler(call);
  });
  return {
    sent,
    view: () => (
      <ConnectPage
        api={createConnectApi(MCP, stub as unknown as typeof fetch)}
        signInHref={SIGN_IN}
        mcpAddress={mcpEndpoint(PRODUCTION_ORIGINS)}
      />
    ),
  };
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

describe('the signed-in Delete account control (issue #324)', () => {
  it('opens an explicit confirmation explaining immediate sign-out, the 7-day purge, what stays anonymised and how to cancel', async () => {
    const { sent, view } = stubApi({ 'GET /connect/state': () => Response.json(CONNECTED) });
    render(view());

    const control = await screen.findByRole('button', { name: 'Delete account' });
    expect(control.className).toContain('delete-account-control');
    await userEvent.click(control);

    const panel = await screen.findByRole('group', { name: /Delete your account\?/ });
    expect(panel.className).toContain('delete-account-confirm');
    expect(panel.textContent).toContain('signed out on every device and browser');
    expect(panel.textContent).toContain('MCP agent loses its access at once');
    expect(panel.textContent).toContain('After 7 days');
    expect(panel.textContent).toContain('Kept anonymously');
    expect(panel.textContent).toContain('donation records and a log of actions stay');
    expect(panel.textContent).toContain('Sign in with Google during the 7 days and choose Cancel deletion');
    expect(screen.getByRole('button', { name: 'Keep my account' })).toBe(document.activeElement);
    expect(sent.some((call) => call.path === '/connect/account/deletion')).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: 'Keep my account' }));
    expect(screen.getByRole('button', { name: 'Delete account' })).toBeTruthy();
    expect(sent.some((call) => call.path === '/connect/account/deletion')).toBe(false);
  });

  it('requests the deletion and shows the signed-out notice with the deletion date', async () => {
    const { sent, view } = stubApi({
      'GET /connect/state': () => Response.json(CONNECTED),
      'POST /connect/account/deletion': () =>
        Response.json({ pendingDeletion: true, requestedAt: REQUESTED_AT, scheduledFor: SCHEDULED_FOR }),
    });
    render(view());

    await userEvent.click(await screen.findByRole('button', { name: 'Delete account' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete my account' }));

    await waitFor(() =>
      expect(sent.some((call) => call.method === 'POST' && call.path === '/connect/account/deletion')).toBe(true),
    );
    expect(await screen.findByText(/Your account is scheduled for deletion on 1 January 2027/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sign in with Google' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Disconnect Zotero key' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete account' })).toBeNull();
  });
});

describe('the pending-deletion notice and Cancel deletion (issue #324)', () => {
  it('shows the date, Cancel deletion, Sign out and the Colophon, and no connected controls', async () => {
    const { view } = stubApi({ 'GET /connect/state': () => Response.json(PENDING) });
    render(view());

    expect(await screen.findByRole('heading', { name: 'Your account is scheduled for deletion' })).toBeTruthy();
    const notice = screen.getByRole('heading', { name: 'Your account is scheduled for deletion' }).closest('section');
    expect(notice?.className).toContain('delete-account-pending');
    expect(screen.getByText('1 January 2027')).toBeTruthy();
    const cancel = screen.getByRole('button', { name: 'Cancel deletion' });
    expect(cancel.className).toContain('delete-account-cancel');
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(screen.getByText(/is not affiliated with Zotero/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Disconnect Zotero key' })).toBeNull();
    expect(screen.queryByLabelText('Zotero API key')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete account' })).toBeNull();
  });

  it('cancels with DELETE and reloads the normal signed-in state', async () => {
    let stateCalls = 0;
    const { sent, view } = stubApi({
      'GET /connect/state': () => {
        stateCalls += 1;
        return Response.json(stateCalls === 1 ? PENDING : NO_KEY);
      },
      'DELETE /connect/account/deletion': () => Response.json({ pendingDeletion: false }),
    });
    render(view());

    await userEvent.click(await screen.findByRole('button', { name: 'Cancel deletion' }));

    await waitFor(() =>
      expect(sent.some((call) => call.method === 'DELETE' && call.path === '/connect/account/deletion')).toBe(true),
    );
    expect(await screen.findByText('Your account deletion was cancelled.')).toBeTruthy();
    expect(await screen.findByLabelText('Zotero API key')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel deletion' })).toBeNull();
    expect(stateCalls).toBe(2);
  });

  it('keeps the pending notice and shows the server sentence when Cancel fails', async () => {
    const { view } = stubApi({
      'GET /connect/state': () => Response.json(PENDING),
      'DELETE /connect/account/deletion': () => Response.json({ error: 'Could not cancel just now.' }, { status: 500 }),
    });
    render(view());

    await userEvent.click(await screen.findByRole('button', { name: 'Cancel deletion' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not cancel just now.');
    expect(screen.getByRole('button', { name: 'Cancel deletion' })).toBeTruthy();
    expect(screen.queryByLabelText('Zotero API key')).toBeNull();
  });
});
