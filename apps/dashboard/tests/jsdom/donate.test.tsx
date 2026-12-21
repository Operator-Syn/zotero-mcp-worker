import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectPage } from '~/components/ConnectPage';
import { DonateControl } from '~/components/DonateControl';
import { DonateFab } from '~/components/DonateFab';
import { UsagePanel } from '~/components/UsagePanel';
import { BOOST_MULTIPLIER } from '~/lib/allowance';
import { createConnectApi } from '~/lib/api';
import { boostDaysAfter, DONATION_BOOST_DAYS, DONATION_MAX_AMOUNT, DONATION_MIN_AMOUNT } from '~/lib/donations';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * The donate control (now behind a floating button, issue #156) against a stubbed `POST /connect/donate` (issues #151,
 * #157): the amount as the exact string typed, the route's own sentence on a refusal with no navigation, both `reused`
 * answers reaching the `payUrl` in a tab of its own, the control absent when signed out, the mirrored bounds, and no
 * inline `style` attribute (the CSP forbids it).
 *
 * The intent's key (issue #165) is here too: one press sends one key, a retry of that press sends the same one, a press
 * after the invoice has been settled sends a new one, and an invoice that has already gone through or expired is said
 * rather than presented as something to pay.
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
      Response.json({ invoiceId: 'INV2-1', amount: '007.00', payUrl: SHOP, status: 'pending', reused: false }),
    );
    expect(invoices(sent)).toHaveLength(1);
    // Read out of the JSON rather than off the raw bytes: the body now carries the intent's key beside the amount, and
    // what this case holds is that the amount reaches the route exactly as typed, never that the body has one field.
    expect(JSON.parse(invoices(sent)[0]?.body ?? '{}').amount).toBe(' 007.00 ');
  });

  it('is posted with the cookie, asking for JSON, and never in the query string', async () => {
    const { sent } = await pressed('25', () =>
      Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, status: 'pending', reused: false }),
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
    await pressed('25', () =>
      Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, status: 'pending', reused }),
    );

    // `reused: true` is ordinary success: the pending invoice came back instead of a second one.
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.sent).toEqual([SHOP]);
    // The drawer that polls the meter is the only thing that will ever say the boost landed, so this page must not be
    // the one navigated away (issue #157). PayPal never sends the donor back to rebuild it.
    expect(assigned).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('opens the tab blank, inside the click, so a popup blocker has nothing to refuse', async () => {
    await pressed('25', () =>
      Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, status: 'pending', reused: false }),
    );
    // The address is assigned once the route has answered, but the window itself is opened at the press: opened after
    // the `await` it would have lost the gesture and been blocked.
    expect(tabs[0]?.url).toBe('');
  });

  it('severs the new tab from this window before the invoice loads', async () => {
    await pressed('25', () =>
      Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, status: 'pending', reused: false }),
    );
    expect(tabs[0]?.opener).toBeNull();
  });

  it('says this page updates itself, and never tells the donor to come back and reload', async () => {
    await pressed('25', () =>
      Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, status: 'pending', reused: false }),
    );

    const status = screen.getByRole('status');
    expect(status.textContent).toMatch(/PayPal opened in another tab/);
    expect(status.textContent).toMatch(/updates by itself/);
    expect(status.textContent).not.toMatch(/reload|refresh/i);
    // A second press reopens the same pending invoice, so the button stays usable while waiting.
    expect(screen.getByRole('button', { name: 'Open PayPal again' })).toBeTruthy();
  });

  it('falls back to this tab when the browser blocks the popup, so the invoice stays reachable', async () => {
    popupsBlocked = true;
    await pressed('25', () =>
      Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, status: 'pending', reused: false }),
    );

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
      Response.json({
        invoiceId: 'INV2-1',
        amount: '25',
        payUrl: 'javascript:alert(1)',
        status: 'pending',
        reused: false,
      }),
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

/**
 * The intent, and what the route says became of it (issue #165).
 *
 * The route used to decide "this is a retry" from the amount and the clock, which refused a person who genuinely wanted
 * to give twice in fifteen minutes. The key is the intent itself: it is minted on the press, held across a retry of
 * that press, and released once the invoice it belongs to has been settled, so the next press is a new intent.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const PENDING = { invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, status: 'pending', reused: false };

function sentBody(call: Sent | undefined): { amount?: unknown; idempotencyKey?: unknown } {
  return JSON.parse(call?.body ?? '{}') as { amount?: unknown; idempotencyKey?: unknown };
}

/** The submit button, whatever it is called right now: a new press, or reopening the invoice that is still waiting. */
async function press(): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: /^(?:Donate|Open PayPal again)$/ }));
}

function mounted(answer: () => Response) {
  const { api, sent } = stub({ 'POST /connect/donate': answer });
  render(<DonateControl api={api} />);
  return { sent };
}

describe('the key that names the intent', () => {
  it('is sent beside the amount, as the 36-character lowercase UUID the route accepts', async () => {
    const { sent } = mounted(() => Response.json(PENDING));
    await userEvent.type(screen.getByLabelText('Amount in US dollars'), '25');
    await press();

    const body = sentBody(invoices(sent)[0]);
    expect(body.amount).toBe('25');
    expect(typeof body.idempotencyKey).toBe('string');
    expect(body.idempotencyKey).toMatch(UUID);
  });

  it('comes from crypto.randomUUID rather than a string this page composed', () => {
    // The route validates the shape, and a key assembled by hand is the one way to get it wrong quietly: this reads the
    // source, because a regex on a random value cannot tell the browser's generator from a lookalike.
    const source = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../src/components/DonateControl.tsx'),
      'utf8',
    );
    expect(source).toMatch(/crypto\.randomUUID\(\)/);
    expect(source).toMatch(/useRef/);
  });

  it('is the same key when the same press is retried, because that is one intent', async () => {
    let calls = 0;
    const { sent } = mounted(() => {
      calls += 1;
      return Response.json({ ...PENDING, reused: calls > 1 });
    });
    await userEvent.type(screen.getByLabelText('Amount in US dollars'), '25');
    await press();
    // The invoice is still waiting, so the button offers it again rather than starting a second one.
    await screen.findByRole('button', { name: 'Open PayPal again' });
    await press();
    await waitFor(() => expect(invoices(sent)).toHaveLength(2));

    expect(sentBody(invoices(sent)[0]).idempotencyKey).toBe(sentBody(invoices(sent)[1]).idempotencyKey);
    // Both presses reached the same invoice, in a tab of its own.
    expect(tabs.map((tab) => tab.sent)).toEqual([[SHOP], [SHOP]]);
  });

  it('is a new key for a new press once the invoice has been settled, so a second gift is never suppressed', async () => {
    let calls = 0;
    const { sent } = mounted(() => {
      calls += 1;
      return calls === 1
        ? Response.json({ invoiceId: 'INV2-1', amount: '25', status: 'cancelled', reused: true })
        : Response.json(PENDING);
    });
    await userEvent.type(screen.getByLabelText('Amount in US dollars'), '25');
    await press();
    await screen.findByRole('status');
    await press();
    await waitFor(() => expect(invoices(sent)).toHaveLength(2));

    const first = sentBody(invoices(sent)[0]).idempotencyKey;
    const second = sentBody(invoices(sent)[1]).idempotencyKey;
    expect(first).toMatch(UUID);
    expect(second).toMatch(UUID);
    expect(second).not.toBe(first);
  });

  it('keeps the key across a 429, which says the invoice is still being made under it', async () => {
    const RETRY = 'An invoice for this gift is still being made. Try again in a moment.';
    const { sent } = mounted(() => Response.json({ error: RETRY }, { status: 429, headers: { 'retry-after': '2' } }));
    await userEvent.type(screen.getByLabelText('Amount in US dollars'), '25');
    await press();
    expect(screen.getByRole('alert').textContent).toBe(RETRY);
    await press();
    await waitFor(() => expect(invoices(sent)).toHaveLength(2));

    expect(sentBody(invoices(sent)[1]).idempotencyKey).toBe(sentBody(invoices(sent)[0]).idempotencyKey);
  });
});

describe('an invoice that cannot be paid', () => {
  it.each([
    ['paid', /already gone through/i],
    ['reversed', /already gone through/i],
  ])('opens no tab for one the route says is %s, and says it went through', async (status, sentence) => {
    const { sent } = mounted(() => Response.json({ invoiceId: 'INV2-1', amount: '25', status, reused: true }));
    await userEvent.type(screen.getByLabelText('Amount in US dollars'), '25');
    await press();

    // No `payUrl` came with it, because there is nothing left to pay: the tab the press opened is closed again and this
    // page does not navigate.
    expect(sent).toHaveLength(1);
    expect(tabs[0]?.sent).toEqual([]);
    expect(tabs[0]?.shut()).toBe(true);
    expect(assigned).toEqual([]);
    const news = await screen.findByRole('status');
    expect(news.textContent).toMatch(sentence);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says a cancelled invoice expired unpaid, and that pressing again starts a new one', async () => {
    mounted(() => Response.json({ invoiceId: 'INV2-1', amount: '25', status: 'cancelled', reused: true }));
    await userEvent.type(screen.getByLabelText('Amount in US dollars'), '25');
    await press();

    expect(tabs[0]?.sent).toEqual([]);
    expect(tabs[0]?.shut()).toBe(true);
    expect(assigned).toEqual([]);
    const news = await screen.findByRole('status');
    expect(news.textContent).toMatch(/expired/i);
    expect(news.textContent).toMatch(/again starts a new one/i);
    // It was news, not a refusal: the person may press the same button once more.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Donate' })).toBeTruthy();
  });

  it('opens the tab for a pending invoice answered to a reused key, which is the same journey', async () => {
    mounted(() => Response.json({ ...PENDING, reused: true }));
    await userEvent.type(screen.getByLabelText('Amount in US dollars'), '25');
    await press();

    expect(tabs[0]?.sent).toEqual([SHOP]);
    expect(assigned).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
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

  it('is in a floating host in the body, outside the sheet and outside the allowance drawer', async () => {
    const { view } = page(() => Response.json(CONNECTED));
    const { container } = render(view);
    const button = await screen.findByRole('button', { name: 'Support Eisora' });
    const host = button.parentElement;
    expect(host?.className).toContain('donate-fab');
    // The sheet leans, so `fixed` inside it would mean fixed to the sheet: the host has to be a child of <body>.
    expect(host?.parentElement).toBe(document.body);
    expect(container.contains(host)).toBe(false);
    expect(container.querySelector('#drawer-usage #donate-amount')).toBeNull();
    expect(container.querySelector('#donate-amount')).toBeNull();
  });

  it('is not on the page when signed out, and nothing asks the route anything', async () => {
    const { view, sent } = page(() => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    render(view);
    await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(screen.queryByLabelText('Amount in US dollars')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Donate' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Support Eisora' })).toBeNull();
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

  it('leaves the allowance drawer without the control, and draws it behind the button with no inline style', async () => {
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
    const { container } = render(
      <>
        <UsagePanel api={api} />
        <DonateFab api={api} />
      </>,
    );
    await screen.findByText(/of today.s allowance used/);
    expect(container.querySelector('#donate-amount')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Support Eisora' }));
    await screen.findByLabelText('Amount in US dollars');
    expect(container.querySelector('[style]')).toBeNull();
    expect(document.body.querySelector('[style]')).toBeNull();
  });
});

describe('the floating button', () => {
  function mount() {
    const { api, sent } = stub({
      'POST /connect/donate': () =>
        Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl: SHOP, status: 'pending', reused: false }),
    });
    render(
      <>
        <button type="button">elsewhere</button>
        <DonateFab api={api} />
      </>,
    );
    return { sent, trigger: screen.getByRole('button', { name: 'Support Eisora' }) };
  }

  it('has a visible label and a closed panel until it is pressed', () => {
    const { trigger } = mount();
    expect(trigger.textContent).toBe('Support Eisora');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector<HTMLElement>('.donate-panel')?.hidden).toBe(true);
  });

  it('opens on a press, and aria-expanded and aria-controls agree with the labelled panel', async () => {
    const { trigger } = mount();
    await userEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const panel = screen.getByRole('dialog', { name: 'Make a donation' });
    expect(trigger.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.hidden).toBe(false);
  });

  it('moves focus into the panel on open, and a second press closes it and keeps focus on the button', async () => {
    const { trigger } = mount();
    await userEvent.click(trigger);
    const panel = screen.getByRole('dialog');
    expect(panel.contains(document.activeElement)).toBe(true);
    await userEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on Escape from inside the panel and returns focus to the button', async () => {
    const { trigger } = mount();
    await userEvent.click(trigger);
    await userEvent.type(screen.getByLabelText('Amount in US dollars'), '5');
    await userEvent.keyboard('{Escape}');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on a click outside and returns focus to the button', async () => {
    const { trigger } = mount();
    await userEvent.click(trigger);
    expect(screen.getByRole('dialog').hidden).toBe(false);
    await userEvent.click(document.body);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('does not take focus from a control the outside click landed on', async () => {
    const { trigger } = mount();
    await userEvent.click(trigger);
    const other = screen.getByRole('button', { name: 'elsewhere' });
    await userEvent.click(other);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(other);
  });

  it('stays open for a click inside the panel', async () => {
    const { trigger } = mount();
    await userEvent.click(trigger);
    await userEvent.click(screen.getByLabelText('Amount in US dollars'));
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('opens and closes by keyboard alone', async () => {
    const { trigger } = mount();
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByLabelText('Amount in US dollars'));
    await userEvent.keyboard('{Escape}');
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps what was typed across a close, and still sends the exact string from behind the button', async () => {
    const { trigger, sent } = mount();
    await userEvent.click(trigger);
    await userEvent.type(screen.getByLabelText('Amount in US dollars'), ' 25 ');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole('button', { name: 'Donate' }));
    expect(JSON.parse(invoices(sent)[0]?.body ?? '{}').amount).toBe(' 25 ');
    // The press reaches the invoice from behind the button too; it now opens a tab of its own rather than taking
    // this page with it (issue #157), and the exact string above is what it asked PayPal for.
    expect(tabs[0]?.sent).toEqual([SHOP]);
    expect(assigned).toEqual([]);
  });

  it('is not hidden by the cabinet: it renders under reduced motion (jsdom has no WebGL2 either), and the stylesheet never gates it', async () => {
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    mount();
    expect(screen.getByRole('button', { name: 'Support Eisora' }).hidden).toBe(false);
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../src/styles/app.css'), 'utf8');
    const rules = css.match(/\.donate-(?:fab|panel)[^{]*\{[^}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThan(0);
    // Positioned by classes, off the bottom-right corner, with the safe-area inset, never `display: none` from a
    // media gate.
    const fab = /\.donate-fab \{[^}]*\}/.exec(css)?.[0] ?? '';
    const panel = /\.donate-panel \{[^}]*\}/.exec(css)?.[0] ?? '';
    expect(fab).toContain('position: fixed');
    expect(fab).toContain('safe-area-inset-bottom');
    expect(fab).toContain('safe-area-inset-right');
    expect(fab).not.toContain('display: none');
    // Off the corner rather than against it (issue #162): both offsets come from one inset, the panel's width is
    // derived from that same value so a wider gap cannot leave the panel hanging over the edge, and no literal offset
    // is left behind to drift back against the frame.
    // The value lives on :root now, because the colophon reserves this same corner and must not hold a second copy of
    // it; `colophon.test.ts` holds that the button derives both offsets from it and never redefines it.
    const root = /:root \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(root).toMatch(/--donate-inset: clamp\(1\.5rem, 4vw, 3rem\)/);
    expect(fab).toMatch(/right: max\(var\(--donate-inset\), env\(safe-area-inset-right\)\)/);
    expect(fab).toMatch(/bottom: max\(var\(--donate-inset\), env\(safe-area-inset-bottom\)\)/);
    expect(fab).not.toMatch(/(?:right|bottom): max\(1rem/);
    expect(fab).toMatch(/max-width: calc\(100vw - 2 \* var\(--donate-inset\)\)/);
    expect(panel).toMatch(/width: min\(24rem, calc\(100vw - 2 \* var\(--donate-inset\)\)\)/);
    expect(panel).toContain('overflow-y: auto');
    // Opening lays the sheet down from the button's corner (issue #176): one authored arrival on the page's own motion
    // scale, composited from transform and opacity only, and never a loop. `theme.test.ts` holds the scale itself; this
    // holds that the panel is what carries it, that the origin is the corner the sheet comes out of, and that the
    // reduced-motion reset reaches it (the universal `*` block, asserted by `theme.test.ts`).
    expect(css).toMatch(/--animate-sheet: sheet-out 420ms var\(--ease-out-expo\) both/);
    const sheet = /@keyframes sheet-out \{[\s\S]*?\n {2}\}/.exec(css)?.[0] ?? '';
    expect(sheet).toContain('translate: 0 0.75rem');
    expect(sheet).toContain('scale: 0.97');
    expect(sheet).toContain('rotate: 0.8deg');
    expect(sheet).toContain('opacity: 0');
    expect(sheet).not.toContain('infinite');
    expect(panel).toMatch(/animation: var\(--animate-sheet\)/);
    expect(panel).toContain('transform-origin: 100% 100%');
  });
  it('draws the separator in the drawer and not at the head of its own panel', () => {
    // The border classes are Tailwind utilities, which sit in a later cascade layer than app.css, so a container
    // override loses whatever its specificity — measured in a browser against the built stylesheet, where an override
    // that looked right did nothing. Whether the control draws the rule is therefore the control's own decision.
    const { api } = stub({});
    const inside = render(<DonateControl api={api} />);
    expect(inside.container.firstElementChild?.className).toContain('border-t-2');
    inside.unmount();

    const alone = render(<DonateControl api={api} topRule={false} />);
    expect(alone.container.firstElementChild?.className).toBeFalsy();
    alone.unmount();
  });
});
