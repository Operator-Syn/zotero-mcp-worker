/**
 * The sweep that ends an unpaid donation invoice (issue #182), run by the Worker's Cron Trigger.
 *
 * An invoice is a checkout link and lives `DONATION_INVOICE_TTL_MS`. Once a pending row is past its
 * `expires_at`, this asks PayPal to cancel the invoice and only then marks the row `cancelled`. The order
 * is the point: a row marked first and a cancel that then failed would leave a payable invoice this product
 * calls dead. A PayPal refusal leaves the row `pending` for the next pass, and the pass is idempotent.
 *
 * Nothing here can touch a paid or reversed row. The candidates come from `expired()`, which selects
 * `pending` only, and `markCancelled()` repeats the guard in its own statement, so a payment that lands
 * between the select and the write wins.
 *
 * Every row is isolated: one invoice's failure is logged and the batch goes on. Nothing in this file throws
 * out of `sweepExpiredInvoices`.
 */

import { DonationInvoiceRepository } from '@zmcp/core';
import { accessToken, cancelInvoice, PayPalError, readInvoice } from './paypal';

/** How many invoices one pass takes. The cron runs every fifteen minutes; a backlog drains over several. */
export const SWEEP_BATCH_SIZE = 50;

export interface SweepSummary {
  considered: number;
  cancelled: number;
  /** Rows left `pending` for the next pass: PayPal refused, or the row did not move. */
  left: number;
}

export async function sweepExpiredInvoices(env: Env, now: number = Date.now()): Promise<SweepSummary> {
  const summary: SweepSummary = { considered: 0, cancelled: 0, left: 0 };
  const invoices = new DonationInvoiceRepository(env.DB);

  let candidates: { invoiceId: string }[];
  try {
    candidates = await invoices.expired(now, SWEEP_BATCH_SIZE);
  } catch (error) {
    console.error('invoice sweep: could not list expired invoices', error);
    return summary;
  }
  summary.considered = candidates.length;
  if (candidates.length === 0) return summary;

  let token: string;
  try {
    token = await accessToken(env);
  } catch (error) {
    console.error('invoice sweep: could not get a PayPal token', error instanceof PayPalError ? error.status : error);
    summary.left = candidates.length;
    return summary;
  }

  for (const { invoiceId } of candidates) {
    try {
      if (await closeOne(env, invoices, invoiceId, token, now)) summary.cancelled += 1;
      else summary.left += 1;
    } catch (error) {
      summary.left += 1;
      console.error(`invoice sweep: ${invoiceId} failed, left pending`, error);
    }
  }
  console.log(`invoice sweep: ${summary.cancelled} cancelled, ${summary.left} left pending of ${summary.considered}`);
  return summary;
}

/** True when this call moved the row to `cancelled`. */
async function closeOne(
  env: Env,
  invoices: DonationInvoiceRepository,
  invoiceId: string,
  token: string,
  now: number,
): Promise<boolean> {
  const result = await cancelInvoice(env, invoiceId, token);

  if (result.outcome === 'failed') {
    console.error(`invoice sweep: PayPal would not cancel ${invoiceId}`, result.status, result.debugId);
    return false;
  }

  if (result.outcome === 'gone') {
    // 404 or 422 says nothing about why: it may be already cancelled, or it may be paid and the webhook not
    // here yet. Only an invoice PayPal itself reports CANCELLED is closed here; anything else, above all a
    // paid one, is left for the webhook or the next pass.
    const status = await readInvoice(env, invoiceId, token)
      .then((invoice) => (typeof invoice.status === 'string' ? invoice.status : null))
      .catch(() => null);
    if (status !== 'CANCELLED') {
      console.error(
        `invoice sweep: ${invoiceId} cannot be cancelled (HTTP ${result.status}) and reads ${status ?? 'unknown'}`,
      );
      return false;
    }
  }

  return invoices.markCancelled(invoiceId, now);
}
