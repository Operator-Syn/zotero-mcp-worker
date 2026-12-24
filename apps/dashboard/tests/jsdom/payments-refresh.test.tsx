import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaymentsPage } from '~/components/PaymentsPage';
import { createConnectApi } from '~/lib/api';
import { PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * Issue #183: the statement notices a payment made in another tab. A pending row is asked for again every five seconds,
 * a settled list is not, returning to the window refetches, and a refetch never disturbs what the reader is looking at.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const SIGN_IN = signInUrl(PRODUCTION_ORIGINS);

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

const PENDING = { status: 'pending', days: 0, paidAt: null } as const;

/** Each call is answered by the next handler, and the last one answers every call after it. */
function script(...answers: ((url: URL) => Response)[]) {
  const calls: URL[] = [];
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    // The Ko-fi claim panel asks on mount (#288); it is not part of the statement sequence.
    if (url.pathname === '/connect/donate/claim') return Response.json({ claimed: [], boostUntil: null });
    calls.push(url);
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (answer === undefined) throw new Error('no answer scripted');
    return answer(url);
  });
  return { api: createConnectApi(MCP, stub as unknown as typeof fetch), calls };
}

const listed =
  (rows: Row[], nextCursor: string | null = null) =>
  () =>
    Response.json({ payments: rows, nextCursor });

/** Lets the pending fetch and the render that follows it settle; the query library notifies on a zero-delay timer. */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1);
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle();
}

function items(): HTMLElement[] {
  return within(screen.getByRole('list')).getAllByRole('listitem');
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-21T10:00:00.000Z'));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('polling while something is pending', () => {
  it('asks again after five seconds, with no reload, and shows the payment once it clears', async () => {
    const waiting = row({ invoiceId: 'INV-P', ...PENDING });
    const { api, calls } = script(listed([waiting]), listed([row({ invoiceId: 'INV-P' })]));
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await settle();
    expect(calls).toHaveLength(1);
    expect(items()[0]?.textContent).toContain('Waiting at PayPal.');

    await advance(4_000);
    expect(calls).toHaveLength(1);
    await advance(1_000);
    expect(calls).toHaveLength(2);
    expect(items()[0]?.textContent).toContain('Cleared.');
    expect(items()[0]?.textContent).not.toContain('Waiting at PayPal.');
  });

  it('stops asking once nothing is pending', async () => {
    const { api, calls } = script(
      listed([row({ invoiceId: 'INV-P', ...PENDING })]),
      listed([row({ invoiceId: 'INV-P' })]),
    );
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await settle();
    await advance(5_000);
    expect(calls).toHaveLength(2);
    await advance(60_000);
    expect(calls).toHaveLength(2);
  });

  it('makes no further call for a list where every row is settled', async () => {
    const rows = [
      row({ invoiceId: 'A', createdAt: 4_000 }),
      row({ invoiceId: 'B', status: 'reversed', createdAt: 3_000 }),
      row({ invoiceId: 'C', status: 'cancelled', ...{ days: 0, paidAt: null }, createdAt: 2_000 }),
    ];
    const { api, calls } = script(listed(rows));
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await settle();
    await advance(120_000);
    expect(calls).toHaveLength(1);
  });

  it('makes no further call for an empty statement', async () => {
    const { api, calls } = script(listed([]));
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await settle();
    await advance(60_000);
    expect(calls).toHaveLength(1);
  });
});

describe('returning to the window', () => {
  it('a focus event refetches a settled list', async () => {
    const { api, calls } = script(listed([row({ invoiceId: 'A', ...PENDING })]), listed([row({ invoiceId: 'A' })]));
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await settle();
    expect(calls).toHaveLength(1);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toHaveLength(2);
    expect(items()[0]?.textContent).toContain('Cleared.');
  });

  it('a tab becoming visible refetches too', async () => {
    const { api, calls } = script(listed([row()]));
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await settle();
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('a refetch does not disturb the reader', () => {
  it('keeps the rows and their order, and never shows the loading line over them', async () => {
    const a = row({ invoiceId: 'A', createdAt: 3_000, ...PENDING });
    const b = row({ invoiceId: 'B', createdAt: 2_000 });
    const { api } = script(listed([a, b]), listed([a, b]));
    const { container } = render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await settle();
    const list = screen.getByRole('list');
    const first = items();

    const seen: boolean[] = [];
    const watcher = new MutationObserver(() => {
      seen.push(container.textContent?.includes('Reading your payments') ?? false);
    });
    watcher.observe(container, { childList: true, subtree: true, characterData: true });
    await advance(5_000);
    watcher.disconnect();

    expect(seen).not.toContain(true);
    expect(screen.getByRole('list')).toBe(list);
    expect(items().map((li) => li.textContent)).toEqual(first.map((li) => li.textContent));
    expect(items()[0]).toBe(first[0]);
    expect(screen.queryByText(/Reading your payments/)).toBeNull();
  });

  it('puts a new row in order and updates a changed row in place', async () => {
    const a = row({ invoiceId: 'A', createdAt: 3_000, ...PENDING });
    const b = row({ invoiceId: 'B', createdAt: 2_000 });
    const fresh = row({ invoiceId: 'NEW', createdAt: 4_000, amount: '2.50', ...PENDING });
    const { api } = script(listed([a, b]), listed([fresh, row({ invoiceId: 'A', createdAt: 3_000 }), b]));
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await settle();
    await advance(5_000);

    const rows = items();
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain('2.50 USD');
    expect(rows[1]?.textContent).toContain('Cleared.');
    expect(rows[2]?.textContent).toContain('10.00 USD');
  });

  it('keeps the older pages and the cursor the reader paged to', async () => {
    const head = [row({ invoiceId: 'A', createdAt: 3_000, ...PENDING }), row({ invoiceId: 'B', createdAt: 2_000 })];
    const older = [row({ invoiceId: 'C', createdAt: 1_000, amount: '2.00' })];
    const { api, calls } = script(
      listed(head, '2000'),
      listed(older, '1000'),
      listed([row({ invoiceId: 'A', createdAt: 3_000 }), head[1] as Row], '2000'),
    );
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Show older payments' }));
    await settle();
    expect(items()).toHaveLength(3);

    await advance(5_000);
    expect(calls.map((url) => url.search)).toEqual(['', '?before=2000', '']);
    expect(items()).toHaveLength(3);
    expect(items().map((li) => li.textContent?.includes('Cleared.'))).toEqual([true, true, true]);
    // The cursor survived: the button asks for what is older than the oldest row shown, not for the first page again.
    fireEvent.click(screen.getByRole('button', { name: 'Show older payments' }));
    await settle();
    expect(calls.at(-1)?.search).toBe('?before=1000');
  });

  it('keeps the rows it has when a refetch fails', async () => {
    const { api } = script(listed([row({ invoiceId: 'A', ...PENDING })]), () =>
      Response.json({ error: 'Try again shortly.' }, { status: 503 }),
    );
    render(<PaymentsPage api={api} signInHref={SIGN_IN} />);
    await settle();
    await advance(5_000);
    expect(items()).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
