/**
 * What the statement says about a payment, in the page's words.
 *
 * `GET /connect/payments` answers a `status` from a closed list of four (`apps/mcp/docs/12-donations.md`), and this table
 * is the page's side of it: one sentence for each, nothing derived from anything else. A status the table has never seen
 * (a route that grew a fifth word before this page did) gets a neutral sentence rather than `undefined` or a guess.
 *
 * Donations are not refundable, and a reversal is something PayPal did, never something a person can ask for. So no
 * sentence here offers, requests or promises money back; `reversed` says what happened and that the boost did not change.
 */
export const PAYMENT_STATUS_SENTENCES: Readonly<Record<string, string>> = {
  pending: 'Waiting at PayPal.',
  paid: 'Cleared.',
  reversed: 'PayPal reversed this payment. Your boost did not change.',
  cancelled: 'Expired unpaid.',
};

/** The sentence for a status, or a neutral one when the page does not know the word. */
export function paymentStatusSentence(status: string): string {
  return Object.hasOwn(PAYMENT_STATUS_SENTENCES, status)
    ? (PAYMENT_STATUS_SENTENCES[status] as string)
    : 'This payment has a status this page does not recognise.';
}

/** The calendar date of an instant, `YYYY-MM-DD`, in the visitor's own zone: the same form the boost line uses. */
export function paymentDate(instant: number): string {
  const date = new Date(instant);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Whether a payment has a receipt. A receipt is for a transaction that happened: a `paid` row, and a `reversed` one
 * (it did happen, and the receipt says it was reversed). `pending` and `cancelled` never cleared, so there is nothing
 * to receipt, and neither does a status this page has never seen.
 */
export function hasReceipt(status: string): boolean {
  return status === 'paid' || status === 'reversed';
}

/** Where a payment's receipt lives. The id is the one PayPal assigned, escaped as one path segment. */
export function receiptPath(invoiceId: string): string {
  return `/connect/payments/${encodeURIComponent(invoiceId)}`;
}
