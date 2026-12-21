import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NO_RECEIPT_SENTENCE,
  ReceiptPage,
  THANKS_HOPE,
  THANKS_LINE,
  thanksNote,
} from '~/components/ReceiptPage';
import { CONTACT_EMAIL } from '~/content/site';
import { createConnectApi } from '~/lib/api';
import { PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';


/**
 * Issue #170: the receipt against a stubbed `GET /connect/payments/{invoiceId}`. A receipt is for a settled transaction;
 * a payment that never cleared gets one sentence and none of the facts. The print rules are held by `receiptPrint.test.ts`.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const SIGN_IN = signInUrl(PRODUCTION_ORIGINS);
const here = dirname(fileURLToPath(import.meta.url));

const CLEARED = new Date(2026, 11, 20, 12, 1).getTime();

function body(overrides: Record<string, unknown> = {}) {
  return {
    invoiceId: 'INV-2026-0042',
    amount: '12.50',
    currency: 'USD',
    status: 'paid',
    createdAt: new Date(2026, 11, 20, 12, 0).getTime(),
    paidAt: CLEARED,
    days: 30,
    ...overrides,
  };
}

function receipt(answer: Response) {
  const stub = vi.fn(async (_input: RequestInfo | URL) => answer);
  return { api: createConnectApi(MCP, stub as unknown as typeof fetch), stub };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the receipt document', () => {
  it('states every fact of a paid transaction, and thanks the donor', async () => {
    const { api, stub } = receipt(Response.json(body()));
    const { container } = render(<ReceiptPage api={api} invoiceId="INV-2026-0042" signInHref={SIGN_IN} />);

    await screen.findByRole('heading', { name: 'Receipt' });
    const text = container.textContent ?? '';
    expect(text).toContain('Eisora');
    expect(text).toContain(CONTACT_EMAIL);
    expect(container.querySelector('.receipt-amount')?.textContent).toBe('12.50');
    expect(container.querySelector('.receipt-currency')?.textContent).toBe('USD');
    expect(text).toContain('20 December 2026');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/u);
    expect(container.querySelector('time')?.getAttribute('datetime')).toBe('2026-12-20');
    expect(container.querySelector('.receipt-invoice')?.textContent).toBe('INV-2026-0042');
    expect(text).toContain('30 days');
    expect(text).toContain(THANKS_LINE);
    expect(text).toContain(thanksNote(30));
    expect(text).toContain(THANKS_HOPE);
    expect(text).toContain('print dialog');
    // The one request is the path segment, and it carries no query string.
    expect(stub.mock.calls.map(([url]) => String(url))).toEqual([`${MCP}/connect/payments/INV-2026-0042`]);
  });

  it('marks a reversed transaction as reversed, because it did happen', async () => {
    const { api } = receipt(Response.json(body({ status: 'reversed' })));
    const { container } = render(<ReceiptPage api={api} invoiceId="INV-2026-0042" signInHref={SIGN_IN} />);
    await screen.findByRole('heading', { name: 'Receipt' });
    expect(container.textContent).toContain('Reversed by PayPal');
    expect(container.textContent).toContain('12.50');
  });

  it.each(['pending', 'cancelled'])('says only the refusal for a %s payment, and none of its facts', async (status) => {
    const { api } = receipt(Response.json(body({ status, days: 0, paidAt: null })));
    const { container } = render(<ReceiptPage api={api} invoiceId="INV-2026-0042" signInHref={SIGN_IN} />);

    await screen.findByText(NO_RECEIPT_SENTENCE);
    const text = container.textContent ?? '';
    for (const fact of [
      '12.50',
      'USD',
      'INV-2026-0042',
      CONTACT_EMAIL,
      THANKS_LINE,
      'Cleared',
    ]) {
      expect(text, fact).not.toContain(fact);
    }
    expect(screen.queryByRole('heading', { name: 'Receipt' })).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the server’s own sentence for an id that is not this account’s, and nothing else', async () => {
    const { api } = receipt(
      Response.json({ error: 'There is no payment with that id on this account.' }, { status: 404 }),
    );
    const { container } = render(<ReceiptPage api={api} invoiceId="INV-X" signInHref={SIGN_IN} />);
    await screen.findByText('There is no payment with that id on this account.');
    expect(container.textContent).not.toContain(CONTACT_EMAIL);
  });

  it('signed out shows the way in and no payment', async () => {
    const { api } = receipt(Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    render(<ReceiptPage api={api} invoiceId="INV-X" signInHref={SIGN_IN} />);
    await screen.findByText('Sign in to continue.');
    expect(screen.getByRole('link', { name: 'Sign in with Google' }).getAttribute('href')).toBe(SIGN_IN);
  });

  it('is plain: no exclamation mark, no spaced middle dot, no total, no boost end', async () => {
    const { api } = receipt(Response.json(body()));
    const { container } = render(<ReceiptPage api={api} invoiceId="INV-2026-0042" signInHref={SIGN_IN} />);
    await screen.findByRole('heading', { name: 'Receipt' });
    const text = `${container.textContent} ${NO_RECEIPT_SENTENCE}`;
    expect(text).not.toContain('!');
    expect(text).not.toContain(' \u00b7 ');
    expect(text).not.toMatch(/total|balance|boost ends|until/i);
  });
});

describe('the closing note', () => {
  it('reads as the first person thanking a donor, with the days from the receipt and no limits', async () => {
    const { api } = receipt(Response.json(body({ days: 30 })));
    const { container } = render(<ReceiptPage api={api} invoiceId="INV-2026-0042" signInHref={SIGN_IN} />);
    await screen.findByRole('heading', { name: 'Receipt' });
    const text = container.textContent ?? '';
    expect(text).toContain('a doubled allowance for the next 30 days.');
    expect(text).not.toMatch(/refund|tax|deduct|not a /i);
  });

  it('says what a row bought, not a typed number', () => {
    expect(thanksNote(1)).toContain('a doubled allowance for one day.');
    expect(thanksNote(1)).not.toContain('days');
    expect(thanksNote(7)).toContain('for the next 7 days.');
    expect(thanksNote(0)).not.toMatch(/allowance|buys/);
    expect(thanksNote(0).endsWith('the hours between.')).toBe(true);
  });
});

describe('the print button', () => {
  it('calls window.print once and does nothing else, and is not labelled Download', async () => {
    const { api, stub } = receipt(Response.json(body()));
    render(<ReceiptPage api={api} invoiceId="INV-2026-0042" signInHref={SIGN_IN} />);
    const button = await screen.findByRole('button', { name: 'Print or save as PDF' });
    expect(screen.queryByText(/download/i)).toBeNull();

    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const calls = stub.mock.calls.length;
    await userEvent.click(button);

    expect(print).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(stub.mock.calls.length).toBe(calls);
    expect(window.location.pathname).toBe('/');
  });
});

describe('the operator address', () => {
  it('is the first contact address apps/landing publishes', () => {
    const legal = readFileSync(resolve(here, '../../../landing/src/content/legal.ts'), 'utf8');
    const match = /export const CONTACT_EMAILS: readonly string\[\] = \[([^\]]*)\]/u.exec(legal);
    expect(match).not.toBeNull();
    const first = (match?.[1] ?? '').split(',')[0]?.trim().replace(/^'|'$/gu, '');
    expect(CONTACT_EMAIL).toBe(first);
  });
});
