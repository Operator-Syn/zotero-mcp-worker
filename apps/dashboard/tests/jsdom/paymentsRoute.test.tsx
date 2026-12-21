import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routeTree } from '~/routeTree.gen';

/**
 * The payments routes through the real route tree. `/connect/payments/$invoiceId` is a child of `/connect/payments`, so
 * the parent has to render an outlet or the child matches, sets its title and then renders the parent's page. The page
 * tests (`payments.test.tsx`, `receipt.test.tsx`) mount the components directly and cannot see that.
 */

const CLEARED = new Date(2026, 11, 20, 12, 1).getTime();

function stubFetch() {
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/connect/payments') {
      return Response.json({
        payments: [
          {
            invoiceId: 'INV2-TEST-1',
            amount: '12.50',
            currency: 'USD',
            status: 'paid',
            createdAt: CLEARED - 60_000,
            paidAt: CLEARED,
            days: 30,
          },
        ],
        nextCursor: null,
      });
    }
    if (pathname === '/connect/payments/INV2-TEST-1') {
      return Response.json({
        invoiceId: 'INV2-TEST-1',
        amount: '12.50',
        currency: 'USD',
        status: 'paid',
        createdAt: CLEARED - 60_000,
        paidAt: CLEARED,
        days: 30,
      });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', stub);
  return stub;
}

async function visit(path: string) {
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [path] }) });
  await router.load();
  return render(<RouterProvider router={router} />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the payments routes', () => {
  it('renders the statement at /connect/payments', async () => {
    stubFetch();
    const { container } = await visit('/connect/payments');

    await screen.findByRole('heading', { name: 'Your payments' });
    await screen.findByText(/INV2-TEST-1|12\.50/);
    expect(container.textContent).toContain('12.50');
    expect(screen.queryByRole('heading', { name: 'Receipt' })).toBeNull();
  });

  it('renders the receipt, and not the statement, at /connect/payments/$invoiceId', async () => {
    const stub = stubFetch();
    const { container } = await visit('/connect/payments/INV2-TEST-1');

    await screen.findByRole('heading', { name: 'Receipt' });
    expect(container.textContent).toContain('INV2-TEST-1');
    expect(container.textContent).toContain('12.50');
    expect(screen.queryByRole('heading', { name: 'Your payments' })).toBeNull();
    expect(screen.queryByText('Reading your payments…')).toBeNull();
    expect(stub.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/connect/payments/INV2-TEST-1']);
  });

  it('gives the receipt tab no text at all', async () => {
    stubFetch();
    await visit('/connect/payments/INV2-TEST-1');

    await screen.findByRole('heading', { name: 'Receipt' });
    // The owner removed "Receipt | Eisora" and then the product name with it: this tab carries nothing, and the
    // browser shows the URL in its place. An omitted meta would fall back to the root's title, so the empty
    // string must be present rather than absent.
    expect(document.title.trim()).toBe('');
  });
});
