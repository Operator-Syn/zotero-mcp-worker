import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoostThanks } from '~/components/BoostThanks';
import { ConnectPage } from '~/components/ConnectPage';
import { PaymentsPage } from '~/components/PaymentsPage';
import { UsagePanel } from '~/components/UsagePanel';
import { createConnectApi } from '~/lib/api';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';
import {
  chargedAmount,
  isReceiptId,
  PAYMENT_STATUS_SENTENCES,
  paymentDate,
  paymentDateLabel,
  paymentStatusSentence,
  receiptPath,
} from '~/lib/payments';

/**
 * Issue #169: the statement page against a stubbed `GET /connect/payments`. The rows are the route's own JSON, in the
 * route's order; every status has its own sentence; an unknown one is neutral; and the page recomputes nothing.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const SIGN_IN = signInUrl(PRODUCTION_ORIGINS);
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');

interface Row {
  rail: 'PayPal';
  invoiceId: string;
  amount: string;
  currency: string;
  status: string;
  createdAt: number;
  paidAt: number | null;
  days: number;
}

interface CodeRow {
  rail: 'code';
  amount: string;
  currency: string;
  status: string;
  redeemedAt: number;
  days: number;
}

function row(overrides: Partial<Row> = {}): Row {
  return {
    rail: 'PayPal',
    invoiceId: 'INV-1',
    amount: '10.00',
    currency: 'USD',
    status: 'paid',
    createdAt: new Date(2026, 11, 20, 12, 0).getTime(),
    paidAt: new Date(2026, 11, 20, 12, 1).getTime(),
    days: 30,
    ...overrides,
  };
}

function codeRow(overrides: Partial<CodeRow> = {}): CodeRow {
  return {
    rail: 'code',
    amount: '25.00',
    currency: 'USD',
    status: 'redeemed',
    redeemedAt: new Date(2026, 11, 19, 9, 0).getTime(),
    days: 30,
    ...overrides,
  };
}

function stubPayments(handler: (url: URL) => Response | Promise<Response>) {
  const calls: URL[] = [];
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    // The Ko-fi claim panel asks on mount (#288); it is not part of the statement and is answered empty.
    if (url.pathname === '/connect/donate/claim') return Response.json({ claimed: [], boostUntil: null });
    calls.push(url);
    return handler(url);
  });
  return { api: createConnectApi(MCP, stub as unknown as typeof fetch), calls, stub };
}

function statement(rows: readonly (Row | CodeRow)[], nextCursor: string | null = null) {
  return stubPayments(() => Response.json({ payments: rows, nextCursor }));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('whose statement it is', () => {
  it('names the signed-in address in the masthead', async () => {
    const { api } = stubPayments(() =>
      Response.json({ account: { email: 'payer@example.com' }, payments: [row()], nextCursor: null }),
    );
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    const phrase = await screen.findByText('signed in as');
    expect(phrase.parentElement?.textContent).toContain('payer@example.com');
  });

  it('says nothing when the answer names no account', async () => {
    const { api } = statement([row()]);
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await screen.findByRole('list');
    expect(screen.queryByText('signed in as')).toBeNull();
  });
});

describe('the statement rows', () => {
  it('renders one row per payment in the order the server sent, with date, amount and currency, status and days', async () => {
    const newer = row({ invoiceId: 'INV-NEW', amount: '1.25', status: 'pending', days: 0, paidAt: null });
    const older = row({
      invoiceId: 'INV-OLD',
      amount: '25.00',
      createdAt: new Date(2026, 10, 2, 9, 30).getTime(),
    });
    const { api, calls } = statement([newer, older]);
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    const list = await screen.findByRole('list');
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(calls.map((url) => url.pathname + url.search)).toEqual(['/connect/payments']);

    expect(items[0]?.textContent).toContain('20 December 2026');
    expect(items[0]?.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}/u);
    expect(items[0]?.textContent).toContain('1.25 USD');
    expect(items[0]?.textContent).toContain('Waiting at PayPal.');
    expect(items[0]?.textContent).toContain('0 days');
    expect(items[1]?.textContent).toContain('2 November 2026');
    expect(items[1]?.textContent).toContain('25.00 USD');
    expect(items[1]?.textContent).toContain('Cleared.');
    expect(items[1]?.textContent).toContain('30 days');
  });

  it('gives each status its own sentence, with reversal saying the boost did not change', async () => {
    const rows = [
      row({ invoiceId: 'A', status: 'pending', days: 0, paidAt: null, createdAt: 4_000 }),
      row({ invoiceId: 'B', status: 'paid', createdAt: 3_000 }),
      row({ invoiceId: 'C', status: 'reversed', createdAt: 2_000 }),
      row({ invoiceId: 'D', status: 'cancelled', days: 0, paidAt: null, createdAt: 1_000 }),
      codeRow({ redeemedAt: 500 }),
    ];
    const { api } = statement(rows);
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    const items = within(await screen.findByRole('list')).getAllByRole('listitem');
    const sentences = [
      'Waiting at PayPal.',
      'Cleared.',
      'PayPal reversed this payment. Your boost did not change.',
      'Expired unpaid.',
      'Code redeemed.',
    ];
    sentences.forEach((sentence, index) => {
      expect(items[index]?.textContent, sentence).toContain(sentence);
    });
    expect(new Set(Object.values(PAYMENT_STATUS_SENTENCES)).size).toBe(5);
    expect(Object.keys(PAYMENT_STATUS_SENTENCES).sort()).toEqual([
      'cancelled',
      'paid',
      'pending',
      'redeemed',
      'reversed',
    ]);
  });

  it('renders a redeemed code beside PayPal rows, with its rail and date, and never a receipt (#171)', async () => {
    const paypal = row({ invoiceId: 'INV-P', createdAt: new Date(2026, 11, 20, 12).getTime() });
    const code = codeRow({ redeemedAt: new Date(2026, 11, 19, 9).getTime(), days: 30 });
    const { api } = statement([paypal, code]);
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    const items = within(await screen.findByRole('list')).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain('PayPal');
    expect(items[0]?.textContent).toContain('Cleared.');
    expect(items[1]?.textContent).toContain('19 December 2026');
    expect(items[1]?.textContent).toContain('Code');
    expect(items[1]?.textContent).toContain('25.00 USD');
    expect(items[1]?.textContent).toContain('Code redeemed.');
    expect(items[1]?.textContent).toContain('30 days');
    expect(within(items[1] as HTMLElement).queryByRole('link', { name: 'Receipt' })).toBeNull();
    expect(within(items[1] as HTMLElement).queryAllByRole('link')).toHaveLength(0);
  });

  it('renders a status it has never seen as a neutral sentence, never undefined', async () => {
    const { api } = statement([row({ status: 'disputed-by-the-future' })]);
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    const item = within(await screen.findByRole('list')).getByRole('listitem');
    expect(item.textContent).toContain('This payment has a status this page does not recognise.');
    expect(item.textContent).not.toMatch(/undefined|null/);
    // The table's own prototype keys are not statuses either.
    for (const odd of ['toString', 'constructor', '__proto__', '']) {
      expect(paymentStatusSentence(odd), odd).toBe('This payment has a status this page does not recognise.');
    }
  });

  it('says where the donate button is when nothing has been paid', async () => {
    const { api } = statement([]);
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    await screen.findByText(/You have not paid anything yet/);
    expect(screen.getByText(/Support Eisora button/)).toBeTruthy();
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByRole('button', { name: /older/i })).toBeNull();
  });

  it('shows the figures the response carried and recomputes none of them', async () => {
    // A boost length and a sum the page could have computed: neither appears, and the days are the response's own.
    const { api } = statement([
      row({ invoiceId: 'A', amount: '12.50', days: 7, createdAt: 2_000 }),
      row({ invoiceId: 'B', amount: '3.00', days: 7, createdAt: 1_000 }),
    ]);
    const { container } = render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    await screen.findByRole('list');
    expect(container.textContent).toContain('12.50 USD');
    expect(container.textContent).toContain('3.00 USD');
    expect(container.textContent).not.toContain('15.50');
    expect(container.textContent).not.toMatch(/\b30 days/);
    expect(container.textContent).not.toMatch(/total|balance|14 days/i);
    expect(readFileSync(resolve(SRC, 'components/PaymentsPage.tsx'), 'utf8')).not.toMatch(
      /DONATION_BOOST_DAYS|boostDaysAfter/,
    );
  });

  it('shows no payment to a signed-out visitor, only the way in', async () => {
    const { api } = stubPayments(() => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    const { container } = render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    await screen.findByText('Sign in to continue.');
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByRole('link', { name: 'Sign in with Google' }).getAttribute('href')).toBe(SIGN_IN);
    expect(container.textContent).not.toMatch(/USD|Cleared|Waiting/);
  });

  it('says the server\u2019s words when it fails, and nothing else about money', async () => {
    const { api } = stubPayments(() => Response.json({ error: 'The ledger is closed.' }, { status: 503 }));
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    expect((await screen.findByRole('alert')).textContent).toBe('The ledger is closed.');
    expect(screen.queryByRole('list')).toBeNull();
  });
});

describe('paging', () => {
  it('merges both rails by the instant each row happened, newest first (#171)', async () => {
    const olderCode = codeRow({ redeemedAt: 1_000, amount: '15.00' });
    const middle = row({ invoiceId: 'INV-MID', createdAt: 2_000, amount: '12.00' });
    const newerCode = codeRow({ redeemedAt: 3_000, amount: '30.00' });
    const { api } = statement([middle, olderCode, newerCode]);
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    const items = within(await screen.findByRole('list')).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('30.00 USD'),
      expect.stringContaining('12.00 USD'),
      expect.stringContaining('15.00 USD'),
    ]);
    expect(items.map((item) => (item.textContent?.includes('PayPal') ? 'PayPal' : 'code'))).toEqual([
      'code',
      'PayPal',
      'code',
    ]);
  });

  it('fetches the next page with the cursor the server issued, appends it in order, and then has no button', async () => {
    const first = [row({ invoiceId: 'A', createdAt: 3_000 }), row({ invoiceId: 'B', createdAt: 2_000 })];
    const second = [row({ invoiceId: 'C', createdAt: 1_000, amount: '2.00' })];
    const { api, calls } = stubPayments((url) =>
      url.searchParams.get('before') === '2000'
        ? Response.json({ payments: second, nextCursor: null })
        : Response.json({ payments: first, nextCursor: '2000' }),
    );
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    await screen.findByRole('list');
    await userEvent.click(screen.getByRole('button', { name: 'Show older payments' }));

    await waitFor(() => expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(3));
    expect(calls.map((url) => url.search)).toEqual(['', '?before=2000']);
    expect(within(screen.getByRole('list')).getAllByRole('listitem')[2]?.textContent).toContain('2.00 USD');
    expect(screen.queryByRole('button', { name: /older/i })).toBeNull();
  });

  it('keeps what it has and says so when the next page fails', async () => {
    const { api } = stubPayments((url) =>
      url.searchParams.has('before')
        ? Response.json({ error: 'Try again shortly.' }, { status: 503 })
        : Response.json({ payments: [row()], nextCursor: '1000' }),
    );
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    await screen.findByRole('list');
    await userEvent.click(screen.getByRole('button', { name: 'Show older payments' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Try again shortly.');
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(1);
  });
});

describe('the client', () => {
  it('sends the cookie and JSON, with no query on the first page and only a numeric cursor after', async () => {
    const { api, stub } = statement([]);
    await api.getPayments();
    await api.getPayments('1766300000000');
    await api.getPayments('abc&tenant=other');

    const sent = stub.mock.calls.map((call) => new URL(String(call[0])));
    expect(sent.map((url) => url.pathname + url.search)).toEqual([
      '/connect/payments',
      '/connect/payments?before=1766300000000',
      '/connect/payments',
    ]);
    for (const [, init] of stub.mock.calls as unknown as [unknown, RequestInit][]) {
      expect(init.credentials).toBe('include');
      expect(init.method).toBe('GET');
    }
  });

  it('refuses an answer that is not the promised shape', async () => {
    for (const body of [
      { payments: [{ invoiceId: 'A' }], nextCursor: null },
      { payments: 'no', nextCursor: null },
      { payments: [], nextCursor: 5 },
      { payments: [row({ days: 'thirty' as unknown as number })], nextCursor: null },
    ]) {
      const { api } = stubPayments(() => Response.json(body));
      await expect(api.getPayments()).resolves.toMatchObject({ kind: 'failed' });
    }
  });
});

describe('the way in', () => {
  const USAGE = {
    limit: 20000,
    used: 10,
    readCalls: 10,
    pages: 0,
    remaining: 19990,
    pagesRemaining: 999,
    resetAt: '2026-12-22T00:00:00.000Z',
    boostUntil: null as number | null,
  };

  it('the allowance drawer links to the statement, and the thank-you note does too', async () => {
    const { api } = stubPayments(() => Response.json({ ...USAGE, boostUntil: Date.now() + 10 * 86_400_000 }));
    const { container } = render(<UsagePanel api={api} />);

    await screen.findByText(/of today/);
    const links = [...container.querySelectorAll('a')].filter(
      (link) => link.getAttribute('href') === '/connect/payments',
    );
    expect(links.map((link) => link.textContent)).toEqual(['See what you have paid', 'Your payments']);
  });

  it('the note alone carries one, and it is not drawn without a live boost', () => {
    const usage = { ...USAGE, boostUntil: Date.now() + 86_400_000 * 5 };
    const live = render(<BoostThanks usage={usage} now={Date.now()} />);
    expect(live.container.querySelector('a[href="/connect/payments"]')).toBeTruthy();
    live.unmount();

    const none = render(<BoostThanks usage={{ ...USAGE, boostUntil: null }} now={Date.now()} />);
    expect(none.container.querySelector('a')).toBeNull();
  });

  it('a signed-out Connect page has no link to the statement', async () => {
    const stub = vi.fn(async () => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    const { container } = render(
      <ConnectPage
        api={createConnectApi(MCP, stub as unknown as typeof fetch)}
        signInHref={SIGN_IN}
        mcpAddress={mcpEndpoint(PRODUCTION_ORIGINS)}
      />,
    );
    await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(container.querySelector('a[href="/connect/payments"]')).toBeNull();
  });

  it('is a route of its own, and the cabinet still has the drawers it had', () => {
    const tree = readFileSync(resolve(SRC, 'routeTree.gen.ts'), 'utf8');
    expect(tree).toContain("'/connect/payments'");
    const route = readFileSync(resolve(SRC, 'routes/connect.payments.tsx'), 'utf8');
    expect(route).toContain("createFileRoute('/connect/payments')");
    const page = readFileSync(resolve(SRC, 'components/ConnectPage.tsx'), 'utf8');
    expect(page).not.toContain('payments');
    const sculta = readFileSync(resolve(SRC, 'three/cabinet.sculta'), 'utf8');
    expect(sculta).toMatch(/count\s*=?\s*5\b/);
  });
});

describe('copy and the CSP', () => {
  it('carries no inline style attribute and no style element, in the render or the source', async () => {
    const { api } = statement([row(), row({ invoiceId: 'B', status: 'reversed', createdAt: 5 })], '5');
    const { container } = render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await screen.findByRole('list');

    expect(container.querySelectorAll('[style]')).toHaveLength(0);
    expect(container.querySelectorAll('style')).toHaveLength(0);
    for (const file of ['components/PaymentsPage.tsx', 'lib/payments.ts', 'routes/connect.payments.tsx']) {
      expect(readFileSync(resolve(SRC, file), 'utf8'), file).not.toMatch(/\bstyle=|<style/);
    }
  });

  it('is plain: no exclamation mark, no spaced middle dot, no emoji, and no word that offers money back', async () => {
    const all = Object.values(PAYMENT_STATUS_SENTENCES).join(' ');
    const { api } = statement([row()]);
    const { container } = render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await screen.findByRole('list');
    const empty = render(<PaymentsPage api={statement([]).api} signInHref={SIGN_IN} />);
    await within(empty.container).findByText(/not paid anything/);

    const text = `${container.textContent} ${empty.container.textContent} ${all} ${paymentStatusSentence('x')}`;
    expect(text).not.toContain('!');
    expect(text).not.toContain(' \u00b7 ');
    expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(text).not.toMatch(/refund|money back|get your money|request a/i);
  });

  it('formats a date as the visitor\u2019s own calendar day, in a machine form and in the one a person reads', () => {
    const instant = new Date(2026, 0, 5, 23, 59).getTime();
    expect(paymentDate(instant)).toBe('2026-01-05');
    expect(paymentDateLabel(instant)).toBe('5 January 2026');
    expect(paymentDateLabel(new Date(2026, 11, 21, 0, 1).getTime())).toBe('21 December 2026');
  });

  it('keeps the machine date in the time element of a row, and the readable one as its text', async () => {
    const { api } = statement([row({ invoiceId: 'INV-T', createdAt: new Date(2026, 11, 21, 12).getTime() })]);
    const { container } = render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await screen.findByRole('list');
    const time = container.querySelector('time');
    expect(time?.getAttribute('datetime')).toBe('2026-12-21');
    expect(time?.textContent).toBe('21 December 2026');
  });

  it('states an amount as charged: two decimals at least, and nothing rounded', () => {
    expect(chargedAmount('2')).toBe('2.00');
    expect(chargedAmount('2.5')).toBe('2.50');
    expect(chargedAmount('12.50')).toBe('12.50');
    expect(chargedAmount('0.125')).toBe('0.125');
    expect(chargedAmount('1,5')).toBe('1,5');
  });
});

describe('the Receipt link (issue #170)', () => {
  it('is on paid and reversed rows only, to that invoice’s receipt, and nowhere on pending or cancelled', async () => {
    const rows = [
      row({ invoiceId: 'INV-WAIT', status: 'pending', days: 0, paidAt: null, createdAt: 4_000 }),
      row({ invoiceId: 'INV-PAID', status: 'paid', createdAt: 3_000 }),
      row({ invoiceId: 'INV-REV', status: 'reversed', createdAt: 2_000 }),
      row({ invoiceId: 'INV-GONE', status: 'cancelled', days: 0, paidAt: null, createdAt: 1_000 }),
    ];
    const { api } = statement(rows);
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);

    const items = within(await screen.findByRole('list')).getAllByRole('listitem');
    const links = items.map((item) => within(item).queryAllByRole('link', { name: 'Receipt' }));
    expect(links.map((found) => found.length)).toEqual([0, 1, 1, 0]);
    expect(links[1]?.[0]?.getAttribute('href')).toBe('/connect/payments/INV-PAID');
    expect(links[2]?.[0]?.getAttribute('href')).toBe('/connect/payments/INV-REV');
    // No disabled button and no placeholder stands where a link is not.
    for (const index of [0, 3]) {
      expect(within(items[index] as HTMLElement).queryByRole('button')).toBeNull();
      expect(items[index]?.textContent).not.toMatch(/receipt/i);
    }
  });
});

describe('the receipt path (issue #204)', () => {
  it('builds the path for an id of the shape PayPal issues', () => {
    expect(receiptPath('INV2-1')).toBe('/connect/payments/INV2-1');
    expect(isReceiptId('INV2-1')).toBe(true);
  });

  it.each(['..', '.', 'INV/1', 'a'.repeat(65)])('falls back to the list for %s, never a path built from it', (id) => {
    expect(isReceiptId(id)).toBe(false);
    expect(receiptPath(id)).toBe('/connect/payments');
  });
});
