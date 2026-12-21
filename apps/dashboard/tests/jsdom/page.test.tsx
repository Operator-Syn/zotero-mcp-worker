import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectPage } from '~/components/ConnectPage';
import { createConnectApi } from '~/lib/api';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * The three states of the page against a stubbed API: one `fetch` router that records every call. The page is rendered
 * with the real client, so what these tests assert on is what would go over the wire.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const SIGN_IN = signInUrl(PRODUCTION_ORIGINS);
const KEY = 'Zk9Qm2Xr7Lp4Vt8Nc3Hb6W';

const PERMISSIONS = {
  user: { library: true, write: false, files: true, notes: true },
  groups: { all: { library: true, write: false } },
};
const CONNECTED = {
  account: { email: 'reader@example.com' },
  connected: true,
  zoteroUserId: '12345',
  permissions: PERMISSIONS,
  libraries: [
    { type: 'user', id: '12345', name: 'Reader', permissions: { library: true, write: false } },
    { type: 'group', id: '98765', name: 'Shared Lab', permissions: { library: true, write: true } },
  ],
};
const WRITABLE_CONNECTED = {
  ...CONNECTED,
  permissions: {
    ...PERMISSIONS,
    user: { ...PERMISSIONS.user, write: true },
    canWrite: true,
    warning: { code: 'write_scope', scope: 'user', count: 1 },
  },
};
const SIGNED_OUT = () => Response.json({ error: 'Sign in to continue.' }, { status: 401 });

/**
 * The page says whose account it is showing (owner, 2026-12-22: "In the dash you
 * cannot see what account is signed in"). Several people share a browser, and a
 * page that shows a library without saying whose is a page where you can act on the
 * wrong account without noticing.
 */
/**
 * The foot of the sheet holds the two ways out: disconnect keeps the session and
 * deletes the key, sign out keeps the key and ends the session. Stacked they read as
 * two unrelated things taken in turn (owner, 2026-12-22: "I think they could fit in
 * the same row"), so they share one row and a test holds them there.
 */
describe('the foot of the sheet', () => {
  it('puts disconnecting and signing out on one row', async () => {
    render(stubApi({ 'GET /connect/state': () => Response.json(CONNECTED) }).view());

    const disconnect = await screen.findByRole('button', { name: 'Disconnect Zotero key' });
    const signOut = screen.getByRole('button', { name: 'Sign out' });

    const row = disconnect.parentElement as HTMLElement;
    // Sign out brings a wrapper of its own for its failure line; that wrapper must be the
    // row's child, not a block below it.
    expect(signOut.parentElement?.parentElement?.parentElement).toBe(row);
    expect(row.className).toContain('flex-wrap');
    // Bottom-aligned, so with the panel open it lines up with the panel's own buttons
    // instead of floating beside the paragraph.
    expect(row.className).toContain('items-end');
    // Disconnecting on the left, leaving at the far right: the two ends of the row
    // (owner, 2026-12-22: "the signout button should be on the right most side").
    // An auto margin, not justify-between, so a wrapped Sign out still ends at the right
    // ("when it stacks like this the signout should still be in the right side").
    expect(signOut.parentElement?.parentElement?.className).toContain('ml-auto');
    expect(row.className).not.toContain('justify-between');
    // And nothing may give it a margin of its own again: that is how it left the row.
    expect(signOut.parentElement?.className).not.toContain('mt-8');
  });

  it('keeps sign out on the row while the remove-key panel is open', async () => {
    render(stubApi({ 'GET /connect/state': () => Response.json(CONNECTED) }).view());

    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect Zotero key' }));

    const panel = await screen.findByRole('group', { name: /Remove this key/ });
    const signOut = screen.getByRole('button', { name: 'Sign out' });

    // The panel shrinks to take what is left, rather than pushing Sign out onto a line of
    // its own: the row keeps both ends while the confirmation is open (owner, 2026-12-22).
    expect(panel.parentElement).toBe(signOut.parentElement?.parentElement?.parentElement);
    expect(panel.className).toContain('flex-1');
    expect((panel.parentElement as HTMLElement).className).toContain('items-end');
  });

  it('keeps sign out on the phases that have no disconnect control', async () => {
    render(
      stubApi({
        'GET /connect/state': () =>
          Response.json({ account: { email: null }, connected: false, permissions: null, libraries: [] }),
      }).view(),
    );
    expect(await screen.findByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Disconnect Zotero key' })).toBeNull();
  });
});

describe('whose account this is', () => {
  it('names the signed-in address in the masthead', async () => {
    render(stubApi({ 'GET /connect/state': () => Response.json(CONNECTED) }).view());
    const phrase = await screen.findByText('signed in as');
    expect(phrase.parentElement?.textContent).toContain('reader@example.com');
  });

  /**
   * The label and the address share one row, and the address is set in the serif
   * (owner, 2026-12-22: "I think they could fit in the same row", after the stacked
   * version came back unreadable). The phrase is the page's own words and stays in the
   * hand; the address is the visitor's data, is read letter by letter, and a
   * handwriting face at caption size on a tinted bar is the one place it cannot be.
   */
  it('keeps the label and the address on one baseline, with the address in the serif', async () => {
    render(stubApi({ 'GET /connect/state': () => Response.json(CONNECTED) }).view());

    const label = await screen.findByText('your Zotero connection');
    const phrase = await screen.findByText('signed in as');
    const line = phrase.parentElement as HTMLElement;
    const address = await screen.findByText('reader@example.com');

    // One row: the label and the identity are siblings in the same baseline-aligned box.
    expect(label.parentElement).toBe(line.parentElement);
    expect(label.parentElement?.className).toContain('items-baseline');

    expect(address.className).toContain('font-serif');
    expect(address.className).not.toContain('font-pen');

    // The address is not a second line under the label: nothing between them stacks.
    expect(line.className).not.toContain('text-right');
    expect(line.className).not.toContain('mt-1');
  });

  it('names the account before a key is pasted too, which is when the wrong one is easiest to miss', async () => {
    render(
      stubApi({
        'GET /connect/state': () =>
          Response.json({
            account: { email: 'reader@example.com' },
            connected: false,
            permissions: null,
            libraries: [],
          }),
      }).view(),
    );
    await screen.findByLabelText('Zotero API key');
    expect(screen.getByText('signed in as').parentElement?.textContent).toContain('reader@example.com');
  });

  it('says nothing about an account it was not told, rather than guessing', async () => {
    const { account: _dropped, ...withoutAccount } = CONNECTED;
    render(stubApi({ 'GET /connect/state': () => Response.json(withoutAccount) }).view());
    await screen.findByText(/Your Zotero key is connected/);
    expect(screen.queryByText('signed in as')).toBeNull();
    expect(screen.queryByText('reader@example.com')).toBeNull();
  });
});
const NO_KEY = () => Response.json({ connected: false, permissions: null, libraries: [] });
/** The meter in the connected view asks for this; the tests below are about everything else on the page. */
const USAGE = () =>
  Response.json({
    limit: 10000,
    used: 12,
    readCalls: 12,
    pages: 0,
    remaining: 9988,
    pagesRemaining: 499,
    resetAt: '2099-01-01T00:00:00.000Z',
    boostUntil: null,
  });

/** The token panel in the connected view asks for this; the tests below are about everything else on the page. */
const NO_TOKENS = () => Response.json({ connected: true, tokens: [], limit: 5 });

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly url: string;
  readonly init: RequestInit;
}

type Handler = (sent: Sent) => Response | Promise<Response>;
type Routes = Partial<Record<string, Handler | Handler[]>>;

/** Answers `METHOD /path` from a handler, or from a queue of them (the last one repeats). */
function stubApi(routes: Routes) {
  const sent: Sent[] = [];
  const queues = new Map<string, Handler[]>();
  for (const [name, handler] of Object.entries({
    'GET /connect/usage': USAGE,
    'GET /connect/tokens': NO_TOKENS,
    ...routes,
  })) {
    if (handler !== undefined) queues.set(name, Array.isArray(handler) ? [...handler] : [handler]);
  }
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const call = { method, path: new URL(url).pathname, url, init: init ?? {} };
    sent.push(call);
    const queue = queues.get(`${method} ${call.path}`);
    const handler = queue && (queue.length > 1 ? queue.shift() : queue[0]);
    if (handler === undefined) throw new Error(`unexpected call: ${method} ${url}`);
    return handler(call);
  });
  const view = (signInHref = SIGN_IN) => (
    <ConnectPage
      api={createConnectApi(MCP, stub as unknown as typeof fetch)}
      signInHref={signInHref}
      mcpAddress={mcpEndpoint(PRODUCTION_ORIGINS)}
    />
  );
  const count = (name: string) => sent.filter((call) => `${call.method} ${call.path}` === name).length;
  return { sent, view, count };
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

/**
 * Issue #4: a signed-in visitor must never be shown the signed-out form while `GET /connect/state` is in flight.
 * The server render and the first client render are both `checking`, and only the answer moves the page off it —
 * whichever of the three answers arrives. The signed-out outcome is held below, in section 1.
 */
describe('0. while the state resolves', () => {
  function deferredState() {
    let answer: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    return { pending, answer: (response: Response) => answer(response) };
  }

  /** The whole signed-out form, not just its button: the link and the sentence that introduces it. */
  function expectNoSignedOutForm() {
    expect(screen.queryByRole('link', { name: 'Sign in with Google' })).toBeNull();
    expect(screen.queryByText(/then give Eisora a Zotero API key/)).toBeNull();
  }

  it('shows the checking line, and no way to sign in, for a signed-in visitor with no key', async () => {
    const { pending, answer } = deferredState();
    render(stubApi({ 'GET /connect/state': () => pending }).view());

    expect(screen.getByText(/Checking whether you are signed in/)).toBeTruthy();
    expectNoSignedOutForm();
    expect(screen.queryByLabelText('Zotero API key')).toBeNull();

    answer(NO_KEY());
    await screen.findByLabelText('Zotero API key');
    expectNoSignedOutForm();
  });

  it('shows the checking line, and no way to sign in, for a signed-in visitor with a key', async () => {
    const { pending, answer } = deferredState();
    render(stubApi({ 'GET /connect/state': () => pending }).view());

    expect(screen.getByText(/Checking whether you are signed in/)).toBeTruthy();
    expectNoSignedOutForm();
    expect(screen.queryByText(/Zotero user ID/)).toBeNull();

    answer(Response.json(CONNECTED));
    await screen.findByText('Zotero user ID 12345');
    expectNoSignedOutForm();
  });
});

describe('1. not signed in', () => {
  it('shows one sentence and one way in, and no form', async () => {
    const { view } = stubApi({ 'GET /connect/state': SIGNED_OUT });
    const { container } = render(view());

    const signIn = await screen.findByRole('link', { name: 'Sign in with Google' });
    const target = new URL(signIn.getAttribute('href') ?? '');
    expect(target.origin).toBe('https://auth.syn-forge.com');
    expect(target.pathname).toBe('/connect/signin');
    expect(target.searchParams.get('return')).toBe('https://dash.eisora.syn-forge.com/');

    expect(container.querySelector('form')).toBeNull();
    expect(container.querySelector('input')).toBeNull();
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    // The only button on the page is the motion switch in the foot; nothing in the sheet but the sign-in link acts.
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.getAllByRole('link', { name: 'Sign in with Google' })).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks the server who is signed in, with the cookie, and shows nothing else until it answers', async () => {
    let answer: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const { view, sent } = stubApi({ 'GET /connect/state': () => pending });
    render(view());

    expect(screen.getByText(/Checking whether you are signed in/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Sign in with Google' })).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.init.credentials).toBe('include');

    answer(SIGNED_OUT());
    await screen.findByRole('link', { name: 'Sign in with Google' });
  });

  it('says what the server said when it cannot tell, and offers to ask again', async () => {
    const { view, count } = stubApi({
      'GET /connect/state': [
        () => Response.json({ error: 'Zotero did not answer. Try again.' }, { status: 502 }),
        NO_KEY,
      ],
    });
    render(view());

    expect((await screen.findByRole('alert')).textContent).toBe('Zotero did not answer. Try again.');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByLabelText('Zotero API key');
    expect(count('GET /connect/state')).toBe(2);
  });
});

describe('2. signed in with no key', () => {
  it('asks for the key in a masked field, says where to make one, and that read-only is enough', async () => {
    const { view } = stubApi({ 'GET /connect/state': NO_KEY });
    render(view());

    const field = await screen.findByLabelText('Zotero API key');
    expect(field.getAttribute('type')).toBe('password');
    expect(field.getAttribute('autocomplete')).toBe('off');

    const link = screen.getByRole('link', { name: 'zotero.org/settings/keys' });
    expect(link.getAttribute('href')).toBe('https://www.zotero.org/settings/keys');
    expect(screen.getByText(/A read-only key is enough/)).toBeTruthy();
    expect(screen.getByText(/stored encrypted/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect this key' })).toBeTruthy();
  });

  it('never writes the key to localStorage or sessionStorage, and sends it once, in a request body', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    const { view, sent } = stubApi({
      'GET /connect/state': [NO_KEY, () => Response.json(CONNECTED)],
      'POST /connect/key': () => Response.json({ connected: true, zoteroUserId: '12345', permissions: PERMISSIONS }),
    });
    render(view());

    await userEvent.type(await screen.findByLabelText('Zotero API key'), KEY);
    getItem.mockClear();
    await userEvent.click(screen.getByRole('button', { name: 'Connect this key' }));
    await screen.findByText('Shared Lab');

    // The storage calls themselves, not the absence of a string: nothing was written, and the only thing read is the
    // motion switch's own key.
    expect(setItem).not.toHaveBeenCalled();
    expect(getItem.mock.calls.every(([name]) => name === 'eisora-motion')).toBe(true);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    // One place holds the key: the body of the one POST. Not a URL, not a header, not the page.
    const holders = sent.filter((call) => JSON.stringify(call.init).includes(KEY) || call.url.includes(KEY));
    expect(holders).toHaveLength(1);
    expect(holders[0]?.method).toBe('POST');
    expect(holders[0]?.path).toBe('/connect/key');
    expect(holders[0]?.init.body).toBe(JSON.stringify({ key: KEY }));
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(window.location.href).not.toContain(KEY);
    expect(window.location.search).toBe('');
  });

  it('does not let the browser submit the form itself', async () => {
    const { view } = stubApi({
      'GET /connect/state': NO_KEY,
      'POST /connect/key': () => Response.json({ error: 'Zotero did not accept that key.' }, { status: 422 }),
    });
    const { container } = render(view());
    await screen.findByLabelText('Zotero API key');

    const form = container.querySelector('form');
    expect(form?.getAttribute('method')?.toLowerCase()).toBe('post');
    const submit = new Event('submit', { bubbles: true, cancelable: true });
    form?.querySelector('input')?.setAttribute('value', KEY);
    form?.dispatchEvent(submit);
    expect(submit.defaultPrevented).toBe(true);
  });
});

describe('3. a refusal', () => {
  it('shows a 422 in the server’s own words, keeps the form, and lets the person correct the key', async () => {
    const { view, count } = stubApi({
      'GET /connect/state': [NO_KEY, () => Response.json(CONNECTED)],
      'POST /connect/key': [
        () => Response.json({ error: 'Zotero did not accept that key.' }, { status: 422 }),
        () => Response.json({ connected: true, zoteroUserId: '12345', permissions: PERMISSIONS }),
      ],
    });
    render(view());

    const field = await screen.findByLabelText('Zotero API key');
    await userEvent.type(field, 'wrongkey');
    await userEvent.click(screen.getByRole('button', { name: 'Connect this key' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Zotero did not accept that key.');
    // Still there, still holding what was typed, and ready for another go.
    expect(screen.getByLabelText('Zotero API key')).toBe(field);
    expect((field as HTMLInputElement).value).toBe('wrongkey');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect((screen.getByRole('button', { name: 'Connect this key' }) as HTMLButtonElement).disabled).toBe(false);

    await userEvent.clear(field);
    await userEvent.type(field, KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Connect this key' }));
    await screen.findByText('Shared Lab');
    expect(count('POST /connect/key')).toBe(2);
  });

  it('shows a failure that stored nothing, also verbatim, and keeps the form', async () => {
    const { view } = stubApi({
      'GET /connect/state': NO_KEY,
      'POST /connect/key': () =>
        Response.json({ error: 'Zotero did not answer. Nothing was stored.' }, { status: 502 }),
    });
    render(view());

    await userEvent.type(await screen.findByLabelText('Zotero API key'), KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Connect this key' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Zotero did not answer. Nothing was stored.');
    expect(screen.getByLabelText('Zotero API key')).toBeTruthy();
  });

  it('holds the form still while it is checking', async () => {
    let answer: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const { view } = stubApi({ 'GET /connect/state': NO_KEY, 'POST /connect/key': () => pending });
    render(view());

    await userEvent.type(await screen.findByLabelText('Zotero API key'), KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Connect this key' }));
    const busy = await screen.findByRole('button', { name: 'Checking with Zotero…' });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('Zotero API key') as HTMLInputElement).readOnly).toBe(true);

    answer(Response.json({ error: 'Zotero did not accept that key.' }, { status: 422 }));
    await screen.findByRole('alert');
  });

  it('returns to sign-in, with the server’s words, when the session ended before the submit', async () => {
    const { view } = stubApi({ 'GET /connect/state': NO_KEY, 'POST /connect/key': SIGNED_OUT });
    render(view());

    await userEvent.type(await screen.findByLabelText('Zotero API key'), KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Connect this key' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Sign in to continue.');
    expect(screen.getByRole('link', { name: 'Sign in with Google' })).toBeTruthy();
    expect(screen.queryByLabelText('Zotero API key')).toBeNull();
    expect(document.body.innerHTML).not.toContain(KEY);
  });
});

describe('4. connected', () => {
  it('shows what Zotero reports in plain words, and the libraries the key reaches', async () => {
    const { view } = stubApi({ 'GET /connect/state': () => Response.json(CONNECTED) });
    render(view());

    const grants = within(await screen.findByRole('region', { name: 'what this key may do' }));
    expect(grants.getByText('Read your library', { exact: false }).textContent).toContain('allowed');
    expect(grants.getByText('Make changes to your library', { exact: false }).textContent).toContain('not allowed');
    expect(grants.getByText('Access your notes', { exact: false }).textContent).toContain(': allowed');
    expect(grants.getByText('Read all your group libraries', { exact: false })).toBeTruthy();

    const libraries = within(screen.getByRole('region', { name: 'libraries it reaches' }));
    const rows = libraries.getAllByRole('listitem').map((row) => row.textContent);
    expect(rows).toEqual(['ReaderYour library, read only', 'Shared LabGroup library, read and make changes']);
    expect(screen.getByText('Zotero user ID 12345')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Disconnect Zotero key' })).toBeTruthy();
  });

  it('shows no number the API did not give: an empty list says so, a missing one is absent', async () => {
    const empty = stubApi({ 'GET /connect/state': () => Response.json({ ...CONNECTED, libraries: [] }) });
    render(empty.view());
    expect(await screen.findByText('No libraries are reachable with this key.')).toBeTruthy();
    cleanup();

    const missing = stubApi({ 'GET /connect/state': () => Response.json({ connected: true, zoteroUserId: '12345' }) });
    render(missing.view());
    await screen.findByText('Zotero user ID 12345');
    expect(screen.queryByRole('region', { name: 'libraries it reaches' })).toBeNull();
    expect(screen.queryByText(/No libraries/)).toBeNull();
  });

  it('warns, in the connected state, what a writable key can do and how to replace it', async () => {
    const { view } = stubApi({ 'GET /connect/state': () => Response.json(WRITABLE_CONNECTED) });
    render(view());

    const warning = within(await screen.findByRole('region', { name: 'this key can make changes' }));
    expect(warning.getByText(/your personal Zotero library/)).toBeTruthy();
    expect(warning.getByText(/anything holding a copy could edit or delete records/)).toBeTruthy();
    expect(warning.getByRole('link', { name: 'zotero.org/settings/keys' })).toBeTruthy();
  });

  it('renders no write warning for a read-only key', async () => {
    const { view } = stubApi({ 'GET /connect/state': () => Response.json(CONNECTED) });
    render(view());

    await screen.findByText('Shared Lab');
    expect(screen.queryByRole('region', { name: 'this key can make changes' })).toBeNull();
  });

  it('shows the server’s words for a stored key it cannot use, with no permissions invented', async () => {
    const { view } = stubApi({
      'GET /connect/state': () =>
        Response.json({
          connected: true,
          zoteroUserId: '12345',
          permissions: null,
          libraries: [],
          error: 'Zotero did not accept the stored key. Reconnect it.',
        }),
    });
    render(view());

    expect((await screen.findByRole('alert')).textContent).toBe('Zotero did not accept the stored key. Reconnect it.');
    expect(screen.queryByRole('region', { name: 'what this key may do' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Disconnect Zotero key' })).toBeTruthy();
  });
});

describe('5. disconnect', () => {
  it('asks first, says what it does and does not do, calls the endpoint once, and returns to the form', async () => {
    const { view, count } = stubApi({
      'GET /connect/state': [() => Response.json(CONNECTED), NO_KEY],
      'POST /connect/disconnect': () => Response.json({ connected: false }),
    });
    render(view());

    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect Zotero key' }));
    const confirm = within(screen.getByRole('group', { name: /Remove this key from Eisora/ }));
    expect(confirm.getByText(/remains valid at zotero\.org until you delete it there/)).toBeTruthy();
    expect(count('POST /connect/disconnect')).toBe(0);

    await userEvent.click(confirm.getByRole('button', { name: 'Remove key' }));
    await screen.findByLabelText('Zotero API key');
    expect(count('POST /connect/disconnect')).toBe(1);
    expect(screen.getByRole('status').textContent).toContain('remains valid at zotero.org until you delete it there');
    expect(screen.queryByText('Shared Lab')).toBeNull();
  });

  it('changes nothing when the person keeps the key', async () => {
    const { view, count } = stubApi({ 'GET /connect/state': () => Response.json(CONNECTED) });
    render(view());

    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect Zotero key' }));
    await userEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.getByRole('button', { name: 'Disconnect Zotero key' })).toBeTruthy();
    expect(screen.getByText('Shared Lab')).toBeTruthy();
    expect(count('POST /connect/disconnect')).toBe(0);
  });

  it('shows a refusal verbatim and stays connected', async () => {
    const { view } = stubApi({
      'GET /connect/state': () => Response.json(CONNECTED),
      'POST /connect/disconnect': () => Response.json({ error: 'Server is busy.' }, { status: 500 }),
    });
    render(view());

    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect Zotero key' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove key' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Server is busy.'));
    expect(screen.getByText('Shared Lab')).toBeTruthy();
  });

  it('follows the server when it ended the session along with the key', async () => {
    const { view } = stubApi({
      'GET /connect/state': [() => Response.json(CONNECTED), SIGNED_OUT],
      'POST /connect/disconnect': () => Response.json({ connected: false }),
    });
    render(view());

    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect Zotero key' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove key' }));
    await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(screen.getByRole('status').textContent).toContain('Your key was removed from Eisora');
  });
});

describe('5a. what to do next', () => {
  const ADDRESS = 'https://zotero-mcp.syn-forge.com/mcp';

  it('shows a connected person the address, where to add it, the sign-in and how to check', async () => {
    const { view } = stubApi({ 'GET /connect/state': () => Response.json(CONNECTED) });
    render(view());

    const section = within(await screen.findByRole('region', { name: 'what to do next' }));
    expect(section.getAllByText(ADDRESS).length).toBeGreaterThan(0);
    expect(section.getByText(`claude mcp add --transport http eisora ${ADDRESS}`, { exact: false })).toBeTruthy();
    expect(section.getByText(/same Google account you used here/)).toBeTruthy();
    expect(section.getByText(/which Zotero libraries it can see/)).toBeTruthy();
  });

  it('says the key is stored and what an assistant needs, and no longer says the service is closed', async () => {
    const { view } = stubApi({ 'GET /connect/state': () => Response.json(CONNECTED) });
    render(view());

    const section = within(await screen.findByRole('region', { name: 'what to do next' }));
    expect(section.getByText(/Your key is stored\./)).toBeTruthy();
    expect(section.getByText(/sign in with the same\s+Google account/)).toBeTruthy();
    expect(section.queryByText(/Not open yet/)).toBeNull();
    expect(section.queryByText(/until the service opens/)).toBeNull();
  });

  it('is not shown before a key is stored, when signed out, or when the server cannot read the stored key', async () => {
    const noKey = stubApi({ 'GET /connect/state': NO_KEY });
    const first = render(noKey.view());
    await screen.findByLabelText('Zotero API key');
    expect(screen.queryByRole('region', { name: 'what to do next' })).toBeNull();
    first.unmount();

    const out = stubApi({ 'GET /connect/state': SIGNED_OUT });
    const second = render(out.view());
    await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(screen.queryByRole('region', { name: 'what to do next' })).toBeNull();
    second.unmount();

    const broken = stubApi({
      'GET /connect/state': () =>
        Response.json({ connected: true, zoteroUserId: '12345', error: 'The stored key can no longer be read.' }),
    });
    render(broken.view());
    await screen.findByText('A Zotero key is stored');
    expect(screen.queryByRole('region', { name: 'what to do next' })).toBeNull();
  });

  it("is not shown when the server reports a problem with the key, even though it knows the key's permissions", async () => {
    const { view } = stubApi({
      'GET /connect/state': () =>
        Response.json({ ...CONNECTED, error: 'Zotero refused the stored key.', libraries: null }),
    });
    render(view());

    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toBe('Zotero refused the stored key.');
    expect(screen.getByText('what this key may do')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'what to do next' })).toBeNull();
  });
});

describe('5b. sign out', () => {
  it('is offered with a key stored, ends the session, shows the signed-out page, and does not touch the key', async () => {
    const { view, count } = stubApi({
      'GET /connect/state': [() => Response.json(CONNECTED), SIGNED_OUT],
      'POST /connect/signout': () => Response.json({ signedOut: true }),
    });
    render(view());

    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(count('POST /connect/signout')).toBe(1);
    expect(count('POST /connect/disconnect')).toBe(0);
    expect(screen.getByRole('status').textContent).toContain('You are signed out');
    expect(screen.getByRole('status').textContent).toContain('Your Zotero key is still stored');
    expect(screen.queryByText('Shared Lab')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });

  it('is offered with no key stored too, which is the person who had nothing else to press', async () => {
    const { view, count } = stubApi({
      'GET /connect/state': NO_KEY,
      'POST /connect/signout': () => Response.json({ signedOut: true }),
    });
    render(view());

    await screen.findByLabelText('Zotero API key');
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(count('POST /connect/signout')).toBe(1);
    expect(count('POST /connect/key')).toBe(0);
    // Nothing was stored, so nothing is said to be "still stored".
    expect(screen.getByRole('status').textContent).toBe('You are signed out.');
  });

  it('is not offered to a person who is not signed in', async () => {
    const { view } = stubApi({ 'GET /connect/state': SIGNED_OUT });
    render(view());

    await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });

  it("says so, in the server's words, and stays signed in when the session could not be ended", async () => {
    const { view } = stubApi({
      'GET /connect/state': () => Response.json(CONNECTED),
      'POST /connect/signout': () =>
        Response.json({ error: 'Could not sign you out. You are still signed in; try again.' }, { status: 502 }),
    });
    render(view());

    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('Could not sign you out. You are still signed in; try again.'),
    );
    expect(screen.getByText('Shared Lab')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Sign in with Google' })).toBeNull();
    // It can be tried again.
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  });
});

describe('6. no key in a URL', () => {
  it('calls nothing with a query string, through sign-in check, submit, listing and disconnect', async () => {
    const { view, sent } = stubApi({
      'GET /connect/state': [NO_KEY, () => Response.json(CONNECTED), NO_KEY],
      'POST /connect/key': () => Response.json({ connected: true, zoteroUserId: '12345', permissions: PERMISSIONS }),
      'POST /connect/disconnect': () => Response.json({ connected: false }),
    });
    render(view());

    await userEvent.type(await screen.findByLabelText('Zotero API key'), KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Connect this key' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect Zotero key' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove key' }));
    await screen.findByLabelText('Zotero API key');

    expect(
      sent
        .map((call) => `${call.method} ${call.path}`)
        .filter((name) => name !== 'GET /connect/usage' && name !== 'GET /connect/tokens'),
    ).toEqual([
      'GET /connect/state',
      'POST /connect/key',
      'GET /connect/state',
      'POST /connect/disconnect',
      'GET /connect/state',
    ]);
    for (const call of sent) {
      expect(new URL(call.url).search, call.url).toBe('');
      expect(new URL(call.url).hash, call.url).toBe('');
      expect(new URL(call.url).origin).toBe(MCP);
      expect(call.init.credentials).toBe('include');
      expect((call.init.headers as Record<string, string>).Accept).toBe('application/json');
    }
  });
});
