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
            rail: 'PayPal',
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
  it.each(['/', '/connect/payments'])('starts %s with a skip link that lands on its main region', async (path) => {
    stubFetch();
    const { container } = await visit(path);

    const skip = container.querySelector('a');
    expect(skip?.textContent).toBe('Skip to the page');
    expect(skip?.getAttribute('href')).toBe('#main');
    expect(container.querySelector('#main')?.tagName).toBe('MAIN');
  });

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

  it("gives the receipt tab its own title, not the root page's", async () => {
    stubFetch();
    await visit('/connect/payments/INV2-TEST-1');

    await screen.findByRole('heading', { name: 'Receipt' });
    // The owner asked for this text to go twice, believing it was page content, then reverted it once he saw it was
    // the browser tab's name. It stays as an assertion so a later pass cannot quietly change what a person reads in
    // their tab strip, and so the failure names the title rather than a missing element.
    expect(document.title).toBe('Receipt | Eisora');
  });
});
