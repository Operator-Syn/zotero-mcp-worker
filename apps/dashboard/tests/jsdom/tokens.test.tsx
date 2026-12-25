import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessTokens } from '~/components/AccessTokens';
import { ConnectPage } from '~/components/ConnectPage';
import { createConnectApi } from '~/lib/api';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * The access token panel against a stubbed API: what it lists, the token shown once and then gone, the limit, the
 * server's own words, the confirmation before a revoke, and a lost session handing the whole page back to sign-in.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const ADDRESS = mcpEndpoint(PRODUCTION_ORIGINS);
const SECRET = 'zmcp_QmZ4Xr7Lp2Vt8Nc3Hb6WkAAAAAAAAAAAAAAAAAAAAAAA';

const row = (id: string, label: string, lastUsedAt: number | null = null) => ({
  id,
  label,
  createdAt: '2026-12-20T10:00:00.000Z',
  lastUsedAt,
});
const list = (tokens: ReturnType<typeof row>[], over: Record<string, unknown> = {}) =>
  Response.json({ connected: true, limit: 5, tokens, ...over });

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly url: string;
  readonly body: string | undefined;
}

function stub(routes: Record<string, () => Response | Promise<Response>>) {
  const sent: Sent[] = [];
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const path = new URL(url).pathname;
    sent.push({ method, path, url, body: typeof init?.body === 'string' ? init.body : undefined });
    const handler = routes[`${method} ${path}`];
    if (handler === undefined) throw new Error(`unexpected call: ${method} ${url}`);
    return handler();
  });
  return { api: createConnectApi(MCP, fetchStub as unknown as typeof fetch), sent };
}

const count = (sent: Sent[], name: string) => sent.filter((call) => `${call.method} ${call.path}` === name).length;

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the list', () => {
  it('shows each token by its label with when it was made and used, and the count against the limit', async () => {
    const { api } = stub({
      'GET /connect/tokens': () =>
        list([row('a'.repeat(16), 'Claude Desktop'), row('b'.repeat(16), 'ChatGPT', 1_800_000_000_000)]),
    });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);

    expect(await screen.findByText('Claude Desktop')).toBeTruthy();
    expect(screen.getByText('ChatGPT')).toBeTruthy();
    expect(screen.getByText(/never used/)).toBeTruthy();
    expect(screen.getByText(/last used around/)).toBeTruthy();
    expect(screen.getByText('2 of 5 tokens.')).toBeTruthy();
    expect(screen.getByText(ADDRESS)).toBeTruthy();
    // The row's own line, whole: `Made …, never used` (issue #123 replaced a middle dot here with a comma).
    const madeLine = screen.getByText(/never used/).closest('p');
    expect(madeLine?.textContent).toMatch(/^Made .+, never used$/);
    expect(madeLine?.textContent).not.toMatch(/\u00b7/);
  });

  it('says there are none, and offers to make one', async () => {
    const { api } = stub({ 'GET /connect/tokens': () => list([]) });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);

    expect(await screen.findByText('You have no access tokens.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Make a token' })).toBeTruthy();
    // The shut drawer's answer, whole, with no separator glyph in it.
    expect(screen.getByText(/^None yet, up to 5$/)).toBeTruthy();
  });

  it('shows the server’s words and no form when the list cannot be had', async () => {
    const { api } = stub({
      'GET /connect/tokens': () =>
        Response.json({ error: 'Sign-in is briefly unavailable. Try again in a few seconds.' }, { status: 503 }),
    });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Sign-in is briefly unavailable. Try again in a few seconds.');
    expect(screen.queryByRole('button', { name: 'Make a token' })).toBeNull();
  });

  it('asks a person with no key to connect one first, and offers no form', async () => {
    const { api } = stub({ 'GET /connect/tokens': () => list([], { connected: false }) });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);

    expect(await screen.findByText('Connect a Zotero key before making a token.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Make a token' })).toBeNull();
  });

  it('loads once, however many times the parent renders with a new callback', async () => {
    const { api, sent } = stub({ 'GET /connect/tokens': () => list([]) });
    const { rerender } = render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    await screen.findByText('You have no access tokens.');
    rerender(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    rerender(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);

    expect(count(sent, 'GET /connect/tokens')).toBe(1);
  });
});

describe('making a token', () => {
  const made = () => Response.json({ ...row('c'.repeat(16), 'Claude Desktop'), token: SECRET }, { status: 201 });

  async function makeOne(api: ReturnType<typeof stub>['api']) {
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    await userEvent.type(await screen.findByLabelText('Name for a new token'), '  Claude Desktop ');
    await userEvent.click(screen.getByRole('button', { name: 'Make a token' }));
  }

  it('sends the label in a POST body, shows the token once with the warning, and lists the new row', async () => {
    const { api, sent } = stub({ 'GET /connect/tokens': () => list([]), 'POST /connect/tokens/create': made });
    await makeOne(api);

    const box = await screen.findByRole('group', { name: /Copy this token now/ });
    const field = within(box).getByLabelText('Claude Desktop') as HTMLInputElement;
    expect(field.value).toBe(SECRET);
    expect(field.readOnly).toBe(true);
    expect(box.textContent).toContain('shown only once');
    expect(box.textContent).toContain('one-way hash');

    const post = sent.find((call) => call.path === '/connect/tokens/create');
    expect(post?.body).toBe(JSON.stringify({ label: 'Claude Desktop' }));
    expect(screen.getByText('1 of 5 tokens.')).toBeTruthy();
    // The new row is in the list, without the secret.
    expect(screen.getAllByText('Claude Desktop').length).toBeGreaterThan(1);
  });

  it('puts the token nowhere but the box: no storage, no cookie, no URL, no request but the one answer', async () => {
    const { api, sent } = stub({ 'GET /connect/tokens': () => list([]), 'POST /connect/tokens/create': made });
    await makeOne(api);
    await screen.findByRole('group', { name: /Copy this token now/ });

    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
    for (const call of sent) {
      expect(call.url).not.toContain(SECRET);
      expect(call.body ?? '').not.toContain(SECRET);
    }
    expect(window.location.href).not.toContain(SECRET);
  });

  it('offers a dismiss button that is never disabled, so it carries no disabled style', async () => {
    const { api } = stub({ 'GET /connect/tokens': () => list([]), 'POST /connect/tokens/create': made });
    await makeOne(api);
    await screen.findByRole('group', { name: /Copy this token now/ });

    const dismiss = screen.getByRole('button', { name: 'I have copied it' });
    expect((dismiss as HTMLButtonElement).disabled).toBe(false);
    expect(dismiss.className).not.toContain('disabled:');
  });

  it('removes the token from the page when it is dismissed, and it cannot be brought back', async () => {
    const { api, sent } = stub({ 'GET /connect/tokens': () => list([]), 'POST /connect/tokens/create': made });
    await makeOne(api);
    await screen.findByRole('group', { name: /Copy this token now/ });

    await userEvent.click(screen.getByRole('button', { name: 'I have copied it' }));

    expect(screen.queryByRole('group', { name: /Copy this token now/ })).toBeNull();
    expect(document.body.textContent).not.toContain(SECRET);
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(count(sent, 'GET /connect/tokens')).toBe(1);
  });

  it('copies the token and says so on the button itself, so nothing is added below it', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(window.navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { api } = stub({ 'GET /connect/tokens': () => list([]), 'POST /connect/tokens/create': made });
    await makeOne(api);
    await userEvent.click(await screen.findByRole('button', { name: 'Copy token' }));

    expect(writeText).toHaveBeenCalledWith(SECRET);
    // The confirmation is the button's own label: a paragraph appearing under it reflowed the panel.
    const copied = await screen.findByRole('button', { name: 'Copied' });
    expect(screen.queryByText('Copied.')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Copied to the clipboard.');
    // The hidden copy of the longer label is what stops `Copied` being narrower than `Copy token`.
    expect(copied.querySelector('[aria-hidden="true"]')?.textContent?.trim()).toBe('Copy token');

    writeText.mockRejectedValueOnce(new Error('denied'));
    await userEvent.click(copied);
    expect((await screen.findByText(/would not copy it/)).getAttribute('role')).toBe('alert');
    expect(screen.getByRole('button', { name: 'Copy failed' })).toBeTruthy();
  });

  it('names the address, the header and its value as three separate things, with no colon in the header', async () => {
    const { api } = stub({ 'GET /connect/tokens': () => list([]) });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    const names = await screen.findAllByText(/^(Address|Header name|Header value)$/);
    const rows = names.map((term) => [term.textContent, term.nextElementSibling?.textContent]);
    expect(rows).toEqual([
      ['Address', ADDRESS],
      ['Header name', 'Authorization'],
      ['Header value', 'Bearer zmcp_…'],
    ]);
    // The old sentence ran the scheme into the header's name, and a client answers "Invalid Header name:
    // Authorization: Bearer", which is exactly what a person then typed. The name is its own row now, and neither
    // header row may carry a colon for anyone to copy.
    expect(rows[1]?.[1]).not.toContain(':');
    expect(rows[2]?.[1]).not.toContain(':');
    expect(document.body.textContent).not.toMatch(/Authorization:\s*Bearer/);
  });

  it('shows a refusal exactly as the server sent it, and makes no row', async () => {
    const { api } = stub({
      'GET /connect/tokens': () => list([]),
      'POST /connect/tokens/create': () =>
        Response.json({ error: 'You already have 5 access tokens. Revoke one first.' }, { status: 422 }),
    });
    await makeOne(api);

    expect((await screen.findByRole('alert')).textContent).toBe('You already have 5 access tokens. Revoke one first.');
    expect(screen.queryByRole('group', { name: /Copy this token now/ })).toBeNull();
    expect(screen.getByText('0 of 5 tokens.')).toBeTruthy();
  });

  it('stops at the limit: the field and the button are off and it says how to make room', async () => {
    const five = ['a', 'b', 'c', 'd', 'e'].map((letter) => row(letter.repeat(16), `agent ${letter}`));
    const { api } = stub({ 'GET /connect/tokens': () => list(five) });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);

    expect(await screen.findByText(/5 of 5 tokens\. Revoke one to make another\./)).toBeTruthy();
    expect((screen.getByLabelText('Name for a new token') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Make a token' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('does not send an empty label', async () => {
    const { api, sent } = stub({ 'GET /connect/tokens': () => list([]), 'POST /connect/tokens/create': made });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    await userEvent.type(await screen.findByLabelText('Name for a new token'), '   ');
    await userEvent.click(screen.getByRole('button', { name: 'Make a token' }));

    expect(count(sent, 'POST /connect/tokens/create')).toBe(0);
  });
});

describe('revoking', () => {
  const rows = () => list([row('a'.repeat(16), 'Claude Desktop'), row('b'.repeat(16), 'ChatGPT')]);

  it('asks first, says what it does, and sends nothing if the person keeps the token', async () => {
    const { api, sent } = stub({ 'GET /connect/tokens': rows });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke Claude Desktop' }));

    expect(screen.getByText(/loses access at once/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Keep it' }));

    expect(count(sent, 'POST /connect/tokens/revoke')).toBe(0);
    expect(screen.getByRole('button', { name: 'Revoke Claude Desktop' })).toBeTruthy();
  });

  it('sends the id, removes the row and says it stopped at once', async () => {
    const { api, sent } = stub({
      'GET /connect/tokens': rows,
      'POST /connect/tokens/revoke': () => Response.json({ revoked: true }),
    });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke Claude Desktop' }));
    await userEvent.click(screen.getByRole('button', { name: 'Revoke it' }));

    expect(await screen.findByText('Revoked Claude Desktop. It stopped working at once.')).toBeTruthy();
    expect(sent.find((call) => call.path === '/connect/tokens/revoke')?.body).toBe(
      JSON.stringify({ id: 'a'.repeat(16) }),
    );
    expect(screen.queryByRole('button', { name: 'Revoke Claude Desktop' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Revoke ChatGPT' })).toBeTruthy();
    expect(screen.getByText('1 of 5 tokens.')).toBeTruthy();
  });

  it('keeps the row and shows the server’s words when the revoke fails', async () => {
    const { api } = stub({
      'GET /connect/tokens': rows,
      'POST /connect/tokens/revoke': () =>
        Response.json({ error: 'Sign-in is briefly unavailable. Try again in a few seconds.' }, { status: 503 }),
    });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke Claude Desktop' }));
    await userEvent.click(screen.getByRole('button', { name: 'Revoke it' }));

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Sign-in is briefly unavailable. Try again in a few seconds.',
    );
    expect(screen.getByText('2 of 5 tokens.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Revoke it' })).toBeTruthy();
  });

  it('says a token that was already gone is gone, and drops the row', async () => {
    const { api } = stub({
      'GET /connect/tokens': rows,
      'POST /connect/tokens/revoke': () => Response.json({ error: 'No such token.' }, { status: 404 }),
    });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke Claude Desktop' }));
    await userEvent.click(screen.getByRole('button', { name: 'Revoke it' }));

    expect(await screen.findByText('Claude Desktop was already gone.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Revoke Claude Desktop' })).toBeNull();
  });

  it('takes a token off the page when it is revoked while it is still being shown', async () => {
    const { api } = stub({
      'GET /connect/tokens': () => list([]),
      'POST /connect/tokens/create': () =>
        Response.json({ ...row('c'.repeat(16), 'Claude Desktop'), token: SECRET }, { status: 201 }),
      'POST /connect/tokens/revoke': () => Response.json({ revoked: true }),
    });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    await userEvent.type(await screen.findByLabelText('Name for a new token'), 'Claude Desktop');
    await userEvent.click(screen.getByRole('button', { name: 'Make a token' }));
    await screen.findByRole('group', { name: /Copy this token now/ });
    await userEvent.click(screen.getByRole('button', { name: 'Revoke Claude Desktop' }));
    await userEvent.click(screen.getByRole('button', { name: 'Revoke it' }));

    await waitFor(() => expect(document.body.innerHTML).not.toContain(SECRET));
  });
});

describe('a lost session', () => {
  it('tells the page, in the server’s words, when the list is refused with 401', async () => {
    const onSignedOut = vi.fn();
    const { api } = stub({
      'GET /connect/tokens': () => Response.json({ error: 'Sign in to continue.' }, { status: 401 }),
    });
    render(<AccessTokens api={api} address={ADDRESS} onSignedOut={onSignedOut} />);

    await waitFor(() => expect(onSignedOut).toHaveBeenCalledWith('Sign in to continue.'));
  });

  it('takes the whole page back to sign-in when a make or a revoke is refused with 401', async () => {
    const connected = {
      connected: true,
      zoteroUserId: '12345',
      permissions: { user: { library: true, write: false, files: true, notes: true }, groups: {} },
      libraries: [],
    };
    const { api } = stub({
      'GET /connect/state': () => Response.json(connected),
      'GET /connect/usage': () =>
        Response.json({
          limit: 10000,
          used: 1,
          readCalls: 1,
          pages: 0,
          remaining: 9999,
          pagesRemaining: 499,
          resetAt: '2099-01-01T00:00:00.000Z',
          boostUntil: null,
        }),
      'GET /connect/tokens': () => list([]),
      'POST /connect/tokens/create': () => Response.json({ error: 'Your session has ended.' }, { status: 401 }),
    });
    render(<ConnectPage api={api} signInHref={signInUrl(PRODUCTION_ORIGINS)} mcpAddress={ADDRESS} />);
    await userEvent.type(await screen.findByLabelText('Name for a new token'), 'Claude Desktop');
    await userEvent.click(screen.getByRole('button', { name: 'Make a token' }));

    expect(await screen.findByRole('link', { name: 'Sign in with Google' })).toBeTruthy();
    expect(screen.getByText('Your session has ended.')).toBeTruthy();
    expect(screen.queryByLabelText('Name for a new token')).toBeNull();
  });
});

describe('markup the CSP allows', () => {
  it('carries no inline style attribute, with a token on show', async () => {
    const { api } = stub({
      'GET /connect/tokens': () => list([row('a'.repeat(16), 'Claude Desktop')]),
      'POST /connect/tokens/create': () =>
        Response.json({ ...row('c'.repeat(16), 'ChatGPT'), token: SECRET }, { status: 201 }),
    });
    const { container } = render(<AccessTokens api={api} address={ADDRESS} onSignedOut={() => {}} />);
    await userEvent.type(await screen.findByLabelText('Name for a new token'), 'ChatGPT');
    await userEvent.click(screen.getByRole('button', { name: 'Make a token' }));
    await screen.findByRole('group', { name: /Copy this token now/ });

    expect(container.querySelectorAll('[style]')).toHaveLength(0);
  });
});
