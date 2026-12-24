/**
 * What the statement says about a payment, in the page's words.
 *
 * `GET /connect/payments` answers a `status` from a closed list of five (`apps/mcp/docs/12-donations.md`), and this table
 * is the page's side of it: one sentence for each, nothing derived from anything else. A status the table has never seen
 * (a route that grew a sixth word before this page did) gets a neutral sentence rather than `undefined` or a guess. A
 * `redeemed` row is a donation code spent while signed in; it has no receipt and no code is shown for it.
 *
 * Donations are not refundable, and a reversal is something PayPal did, never something a person can ask for. So no
 * sentence here offers, requests or promises money back; `reversed` says what happened and that the boost did not change.
 */
export const PAYMENT_STATUS_SENTENCES: Readonly<Record<string, string>> = {
  pending: 'Waiting at PayPal.',
  paid: 'Cleared.',
  reversed: 'PayPal reversed this payment. Your boost did not change.',
  cancelled: 'Expired unpaid.',
  redeemed: 'Code redeemed.',
};

/** The sentence for a status, or a neutral one when the page does not know the word. */
export function paymentStatusSentence(status: string): string {
  return Object.hasOwn(PAYMENT_STATUS_SENTENCES, status)
    ? (PAYMENT_STATUS_SENTENCES[status] as string)
    : 'This payment has a status this page does not recognise.';
}

/**
 * The calendar date of an instant, `YYYY-MM-DD`, in the visitor's own zone. This is the machine form, for a `<time
 * dateTime>` attribute; a person reads `paymentDateLabel`.
 */
export function paymentDate(instant: number): string {
  const date = new Date(instant);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/**
 * The one date a person reads, for the statement and the receipt alike: `21 December 2026`, in the visitor's own zone.
 * Built from local parts rather than `Intl`, so the words do not depend on the runtime's locale data and the day is the
 * same day `paymentDate` names.
 */
export function paymentDateLabel(instant: number): string {
  const date = new Date(instant);
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

/**
 * An amount as it was charged: at least two decimals, so `2` reads `2.00`. A string rather than a number, because the
 * server states the charged value and a float would round it. Anything that is not a plain decimal is returned as it came.
 */
export function chargedAmount(amount: string): string {
  const match = /^(\d+)(?:\.(\d*))?$/u.exec(amount);
  if (match === null) return amount;
  return `${match[1]}.${(match[2] ?? '').padEnd(2, '0')}`;
}

/**
 * Whether a payment has a receipt. A receipt is for a transaction that happened: a `paid` row, and a `reversed` one
 * (it did happen, and the receipt says it was reversed). `pending` and `cancelled` never cleared, so there is nothing
 * to receipt, and neither does a status this page has never seen.
 */
export function hasReceipt(status: string): boolean {
  return status === 'paid' || status === 'reversed';
}

/**
 * Whether an invoice id may be put in a URL. Only letters, digits, `_` and `-`: `encodeURIComponent` escapes a `/` but
 * leaves `.` and `..`, and a path built from `..` normalises to another route on the same origin (issue #204).
 */
export function isReceiptId(invoiceId: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/u.test(invoiceId);
}

/**
 * Where a payment's receipt lives. The id is the one PayPal assigned, checked by `isReceiptId` before it becomes a path.
 * An id that fails the check has no receipt, so the link goes to the list it was on rather than to a path built from it.
 */
export function receiptPath(invoiceId: string): string {
  return isReceiptId(invoiceId) ? `/connect/payments/${encodeURIComponent(invoiceId)}` : '/connect/payments';
}
