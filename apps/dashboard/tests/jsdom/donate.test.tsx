import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectPage } from '~/components/ConnectPage';
import { DonateControl } from '~/components/DonateControl';
import { UsagePanel } from '~/components/UsagePanel';
import { BOOST_MULTIPLIER } from '~/lib/allowance';
import { createConnectApi } from '~/lib/api';
import { boostDaysAfter, DONATION_BOOST_DAYS, DONATION_MAX_AMOUNT, DONATION_MIN_AMOUNT } from '~/lib/donations';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * The donate control against a stubbed `POST /connect/donate` (issues #151, #157): the amount as the exact string typed,
 * the route's own sentence on a refusal with no navigation, both `reused` answers reaching the `payUrl`, the control
 * absent when signed out, the mirrored bounds, and no inline `style` attribute (the CSP forbids it).
 *
 * The journey is two replaced windows: `window.open` answers a fake tab that records the address it was sent to, was
 * closed or had its `opener` severed, and `window.location.assign` records instead of driving jsdom to a real URL.
 * What is under test is which of the two got the invoice address — the tab, or this page — because a page navigated
 * away is a page that can no longer show the boost.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const SHOP = 'https://www.sandbox.paypal.com/invoice/payerView/details/INV2-TEST';
// The route's sentence, quoted here as a fixture: the page has to render whatever it was sent, so the numbers in it are
// the server's and this test never compares them to the mirrored bounds.
const REFUSAL =
  'Give an amount from 1.25 to 500.00 as a plain decimal with at most two fractional digits, for example 25.00.';

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly credentials: RequestCredentials | undefined;
  readonly accept: string | undefined;
  readonly body: string | undefined;
}

function stub(routes: Record<string, (body: unknown) => Response | Promise<Response>>) {
  const sent: Sent[] = [];
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    sent.push({
      method,
      path: url.pathname,
      search: url.search,
      credentials: init?.credentials,
      accept: (init?.headers as Record<string, string> | undefined)?.Accept,
      body,
    });
    const handler = routes[`${method} ${url.pathname}`];
    if (handler === undefined) throw new Error(`unexpected call: ${method} ${url.pathname}`);
    return handler(body === undefined ? undefined : JSON.parse(body));
  });
  return { api: createConnectApi(MCP, fetchStub as unknown as typeof fetch), sent };
}

const invoices = (sent: Sent[]) => sent.filter((call) => `${call.method} ${call.path}` === 'POST /connect/donate');

/** A tab `window.open` answered with: where it was sent, whether it was shut, and its severed `opener`. */
interface FakeTab {
  readonly url: string;
  readonly sent: string[];
  readonly shut: () => boolean;
  readonly location: { assign: (url: string) => void };
  opener: unknown;
  close: () => void;
}

let assigned: string[] = [];
let tabs: FakeTab[] = [];
let popupsBlocked = false;
let original: Location;
let originalOpen: typeof window.open;

beforeEach(() => {
  assigned = [];
  tabs = [];
  popupsBlocked = false;
  original = window.location;
  Reflect.deleteProperty(window, 'location');
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: { assign: (url: string) => void assigned.push(url), href: '', search: '' },
  });
  // A popup blocker answers null; otherwise a blank tab, which the control points at the invoice once the route has
  // answered. Recording the address it was opened with is what shows the tab is opened inside the click rather than
  // after an `await`, where the gesture is gone and the browser refuses it.
  originalOpen = window.open;
  window.open = ((url?: string) => {
    if (popupsBlocked) return null;
    let shut = false;
    const sent: string[] = [];
    const tab: FakeTab = {
      url: url ?? '',
      sent,
      shut: () => shut,
      opener: {},
      location: { assign: (target: string) => void sent.push(target) },
      close: () => {
        shut = true;
      },
    };
    tabs.push(tab);
    return tab as unknown as Window;
  }) as unknown as typeof window.open;
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: original });
  window.open = originalOpen;
  vi.restoreAllMocks();
});

async function pressed(amount: string, answer: () => Response | Promise<Response>) {
  const { api, sent } = stub({ 'POST /connect/donate': answer });
  render(<DonateControl api={api} />);
  await userEvent.type(screen.getByLabelText('Amount in US dollars'), amount);
  await userEvent.click(screen.getByRole('button', { name: 'Donate' }));
  return { sent, api };
}

describe('the amount', () => {
  it('is posted as the exact string the person typed, never trimmed or normalised', async () => {
    // Leading zeros and the spaces around a pasted value survive: the route decides what an amount is, and the string it
    // judges has to be the one the person gave it.
    const { sent } = await pressed(' 007.00 ', () =>
      Response.json({ invoiceId: 'INV2-1', amount: '007.00', payUrl: SHOP, reused: false }),
    );
    expect(invoices(sent)).toHaveLength(1);
    expect(invoices(sent)[0]?.body).toBe('{"amount":" 007.00 "}');
  });

  it('is posted with the cookie, asking for JSON, and never in the query string', async () => {
    const { sent } = await pressed('25', () =>
      Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, reused: false }),
    );
    const [call] = invoices(sent);
    expect(call?.search).toBe('');
    expect(call?.credentials).toBe('include');
    expect(call?.accept).toBe('application/json');
  });

  it('says in numbers what a donation buys, before the payment', () => {
    const { api } = stub({});
    const { container } = render(<DonateControl api={api} />);
    const text = container.textContent ?? '';
    // Every figure is interpolated from the mirrored constants, so a drift in core's numbers either changes this
    // sentence or fails the mirror tests below, and never leaves a second copy typed here.
    expect(text).toContain(`${BOOST_MULTIPLIER}× your daily allowance for ${DONATION_BOOST_DAYS} days`);
    expect(text).toContain(`A second donation adds ${boostDaysAfter(1)} more days`);
    expect(text).toContain(`From $${DONATION_MIN_AMOUNT} to $${DONATION_MAX_AMOUNT}.`);
  });

  it('types neither figure into the component, so the sentence is the constants and no second copy', () => {
    // The rendered assertion above cannot tell an interpolation from a literal that happens to equal it, so this reads
    // the source: the sentence has to name the imports, and neither figure may appear spelled out.
    const path = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/components/DonateControl.tsx');
    const source = readFileSync(path, 'utf8');
    expect(source).toMatch(/\{BOOST_MULTIPLIER\}× your daily allowance for \{DONATION_BOOST_DAYS\} days/);
    expect(source).toMatch(/\{boostDaysAfter\(1\)\} more days/);
    expect(source).not.toMatch(/2× your daily allowance/);
    expect(source).not.toMatch(/for 30 days/);
  });
});

describe('a refusal', () => {
  it("renders the route's sentence verbatim and sends nobody anywhere", async () => {
    await pressed('1', () => Response.json({ error: REFUSAL }, { status: 422 }));

    expect(screen.getByRole('alert').textContent).toBe(REFUSAL);
    expect(assigned).toEqual([]);
    // Not a rewording: the page adds no sentence of its own beside the server's.
    const alert = screen.getByRole('alert');
    expect(alert.textContent).not.toMatch(/minimum|try again|at least/i);
  });

  it("is also the shape of a signed-out answer, in the server's words", async () => {
    await pressed('25', () => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    expect(screen.getByRole('alert').textContent).toBe('Sign in to continue.');
    expect(assigned).toEqual([]);
  });
});

describe('an invoice', () => {
  it.each([
    ['a new invoice', false],
    ['a resumed one', true],
  ])('opens the payUrl in a new tab for %s and leaves this page where it is', async (_label, reused) => {
    await pressed('25', () => Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, reused }));

    // `reused: true` is ordinary success: the pending invoice came back instead of a second one.
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.sent).toEqual([SHOP]);
    // The drawer that polls the meter is the only thing that will ever say the boost landed, so this page must not be
    // the one navigated away (issue #157). PayPal never sends the donor back to rebuild it.
    expect(assigned).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('opens the tab blank, inside the click, so a popup blocker has nothing to refuse', async () => {
    await pressed('25', () => Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, reused: false }));
    // The address is assigned once the route has answered, but the window itself is opened at the press: opened after
    // the `await` it would have lost the gesture and been blocked.
    expect(tabs[0]?.url).toBe('');
  });

  it('severs the new tab from this window before the invoice loads', async () => {
    await pressed('25', () => Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, reused: false }));
    expect(tabs[0]?.opener).toBeNull();
  });

  it('says this page updates itself, and never tells the donor to come back and reload', async () => {
    await pressed('25', () => Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, reused: false }));

    const status = screen.getByRole('status');
    expect(status.textContent).toMatch(/PayPal opened in another tab/);
    expect(status.textContent).toMatch(/updates by itself/);
    expect(status.textContent).not.toMatch(/reload|refresh/i);
    // A second press reopens the same pending invoice, so the button stays usable while waiting.
    expect(screen.getByRole('button', { name: 'Open PayPal again' })).toBeTruthy();
  });

  it('falls back to this tab when the browser blocks the popup, so the invoice stays reachable', async () => {
    popupsBlocked = true;
    await pressed('25', () => Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, reused: false }));

    expect(tabs).toEqual([]);
    expect(assigned).toEqual([SHOP]);
  });

  it('closes the tab the press opened when the route refuses, and navigates nowhere', async () => {
    await pressed('1', () => Response.json({ error: REFUSAL }, { status: 422 }));

    expect(tabs[0]?.shut()).toBe(true);
    expect(assigned).toEqual([]);
    expect(screen.getByRole('alert').textContent).toBe(REFUSAL);
  });

  it('refuses a payUrl that is not an address to pay at, closes the tab and navigates nowhere', async () => {
    await pressed('25', () =>
      Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: 'javascript:alert(1)', reused: false }),
    );
    expect(assigned).toEqual([]);
    expect(tabs[0]?.sent).toEqual([]);
    expect(tabs[0]?.shut()).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe('The server answered, but not in a shape this page can read.');
  });

  it('reports a decisive failure as the server sent it, closes the tab and navigates nowhere', async () => {
    await pressed('25', () => Response.json({ error: 'paypal_unavailable' }, { status: 502 }));
    expect(screen.getByRole('alert').textContent).toBe('paypal_unavailable');
    expect(assigned).toEqual([]);
    expect(tabs[0]?.shut()).toBe(true);
  });
});

describe('where it appears', () => {
  const CONNECTED = {
    connected: true,
    zoteroUserId: '12345',
    permissions: { user: { library: true, write: false, files: true, notes: true }, groups: {} },
    libraries: [],
  };

  function page(state: () => Response) {
    const { api, sent } = stub({
      'GET /connect/state': state,
      'GET /connect/usage': () =>
        Response.json({
          limit: 20000,
          used: 3140,
          readCalls: 3000,
          pages: 7,
          remaining: 16860,
          pagesRemaining: 843,
          resetAt: '2026-12-21T00:00:00.000Z',
          boostUntil: null,
        }),
    });
    return {
      sent,
      view: (
        <ConnectPage
          api={api}
          signInHref={signInUrl(PRODUCTION_ORIGINS)}
          mcpAddress={mcpEndpoint(PRODUCTION_ORIGINS)}
        />
      ),
    };
  }

  it('is inside the allowance drawer, where what a donation buys belongs', async () => {
    const { view } = page(() => Response.json(CONNECTED));
    const { container } = render(view);
    await screen.findByLabelText('Amount in US dollars');
    expect(container.querySelector('#drawer-usage #donate-amount')).not.toBeNull();
  });

  it('is not on the page when signed out, and nothing asks the route anything', async () => {
    const { view, sent } = page(() => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    render(view);
    await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(screen.queryByLabelText('Amount in US dollars')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Donate' })).toBeNull();
    expect(invoices(sent)).toEqual([]);
  });
});

describe('the mirrored bounds', () => {
  function coreSource(file: string): string {
    // A path from the module's own location, as a string: the jsdom `URL` class is not the one `fileURLToPath` wants.
    return readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), `../../../../packages/core/src/${file}`),
      'utf8',
    );
  }

  it('are the amounts `packages/core/src/donations.ts` enforces, not literals of this app', () => {
    const source = coreSource('donations.ts');
    const min = /export const DONATION_MIN_AMOUNT = '([^']+)'/.exec(source)?.[1];
    const max = /export const DONATION_MAX_AMOUNT = '([^']+)'/.exec(source)?.[1];
    expect(min).toBeTruthy();
    expect(max).toBeTruthy();
    expect(DONATION_MIN_AMOUNT).toBe(min);
    expect(DONATION_MAX_AMOUNT).toBe(max);
  });

  it('are the days `packages/core/src/tenants.ts` boosts for', () => {
    const source = coreSource('tenants.ts');
    const days = /export const BOOST_DURATION_DAYS = ([\d]+)/.exec(source)?.[1];
    expect(days).toBeTruthy();
    expect(DONATION_BOOST_DAYS).toBe(Number(days));
    expect(boostDaysAfter(1)).toBe(Number(days));
    expect(boostDaysAfter(2)).toBe(Number(days) * 2);
  });
});

describe('the page it is drawn on', () => {
  it('carries no inline style attribute, including once a refusal is on screen', async () => {
    const { api } = stub({ 'POST /connect/donate': () => Response.json({ error: REFUSAL }, { status: 422 }) });
    const { container } = render(<DonateControl api={api} />);
    await userEvent.type(screen.getByLabelText('Amount in US dollars'), '1');
    await userEvent.click(screen.getByRole('button', { name: 'Donate' }));
    await screen.findByRole('alert');

    expect(container.querySelector('[style]')).toBeNull();
    expect(container.innerHTML).not.toMatch(/\sstyle=/);
  });

  it('draws the same control inside the panel the signed-in person sees', async () => {
    const { api } = stub({
      'GET /connect/usage': () =>
        Response.json({
          limit: 20000,
          used: 0,
          readCalls: 0,
          pages: 0,
          remaining: 20000,
          pagesRemaining: 1000,
          resetAt: '2026-12-21T00:00:00.000Z',
          boostUntil: null,
        }),
    });
    const { container } = render(<UsagePanel api={api} />);
    await screen.findByLabelText('Amount in US dollars');
    expect(container.querySelector('[style]')).toBeNull();
  });
});
