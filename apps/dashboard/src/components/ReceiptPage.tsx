import { useEffect, useState } from 'react';
import { CONTACT_EMAIL, PRODUCT_NAME } from '~/content/site';
import type { ConnectApi, ReceiptResult } from '~/lib/api';
import { hasReceipt, paymentDate } from '~/lib/payments';
import { Sheet } from './Sheet';

/** What the page says for a payment that never cleared. The receipt is for a transaction that happened. */
export const NO_RECEIPT_SENTENCE = 'This payment has no receipt, because it has not been paid.';

/** The two limits of the document, as sentences. A donation is a gift, so neither a tax paper nor a refund is on offer. */
export const NOT_A_TAX_DOCUMENT = 'This is a record of a donation and not a tax document.';
export const NOT_REFUNDABLE = 'Donations are not refundable.';

/** The one line about what the print dialog offers. The browser decides where a saved file goes, so nothing downloads. */
export const PRINT_DIALOG_LINE = 'Your browser’s print dialog lets you print this page or save it as a PDF.';

interface ReceiptPageProps {
  readonly api: ConnectApi;
  readonly invoiceId: string;
  /** Where "Sign in with Google" goes. */
  readonly signInHref: string;
}

type View = { readonly phase: 'checking' } | { readonly phase: 'answered'; readonly result: ReceiptResult };

const LINK = 'underline decoration-blue-pen decoration-2 underline-offset-4';

function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * The receipt for one settled donation (issue #170): the page, printed, on the site's own paper.
 *
 * Only a `paid` or `reversed` row has one. For `pending` and `cancelled` the page says so in one sentence and shows
 * none of the facts, so a bill cannot be mistaken for a receipt. It states what the server said about this one
 * transaction (amount and currency, when it cleared, the invoice id PayPal assigned, the days it added) and adds up
 * nothing. There is no boost end: that belongs to the account, and after a second donation it is not a fact about this
 * one. The print rules are in `app.css`, in the `@media print` block.
 */
export function ReceiptPage({ api, invoiceId, signInHref }: ReceiptPageProps) {
  const [view, setView] = useState<View>({ phase: 'checking' });

  useEffect(() => {
    let current = true;
    void api.getReceipt(invoiceId).then((result) => {
      if (current) setView({ phase: 'answered', result });
    });
    return () => {
      current = false;
    };
  }, [api, invoiceId]);

  const result = view.phase === 'answered' ? view.result : null;
  const settled = result?.kind === 'found' && hasReceipt(result.receipt.status) ? result.receipt : null;

  return (
    <main className="receipt-main mx-auto w-full max-w-[44rem] px-5 py-14 lg:py-20">
      <Sheet className="receipt-paper [--tilt:0deg] px-6 pb-10 pt-10 sm:px-10">
        {view.phase === 'checking' && (
          <p role="status" data-needs-script className="text-[1.1rem] text-ink-soft">
            Reading your receipt…
          </p>
        )}
        {result?.kind === 'signed-out' && (
          <>
            <p role="alert" className="text-[1.1rem] text-red-pen">
              {result.message}
            </p>
            <a href={signInHref} className="receipt-nav pen-button mt-8 no-underline">
              Sign in with Google
            </a>
          </>
        )}
        {(result?.kind === 'gone' || result?.kind === 'failed') && (
          <p role="alert" className="text-[1.1rem] text-red-pen">
            {result.message}
          </p>
        )}
        {result?.kind === 'found' && settled === null && <p className="text-[1.1rem]">{NO_RECEIPT_SENTENCE}</p>}
        {settled !== null && <Document receipt={settled} />}
      </Sheet>
      <p className="receipt-nav mt-6 text-[1rem]">
        <a href="/connect/payments" className={LINK}>
          Back to your payments
        </a>
      </p>
    </main>
  );
}

function Document({ receipt }: { readonly receipt: Extract<ReceiptResult, { kind: 'found' }>['receipt'] }) {
  return (
    <article aria-labelledby="receipt-title">
      <header className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <p className="font-serif text-2xl font-bold italic">{PRODUCT_NAME}</p>
        <p className="text-[0.95rem] text-ink-soft">{CONTACT_EMAIL}</p>
      </header>
      <h1 id="receipt-title" className="mt-8 font-serif text-[1.6rem] font-bold tracking-tight">
        Receipt
      </h1>
      <p className="mt-2 font-serif text-[clamp(2.4rem,7vw,3.6rem)] font-bold leading-none">
        {receipt.amount} <span className="text-[0.5em]">{receipt.currency}</span>
      </p>
      <dl className="mt-8 grid grid-cols-[auto_1fr] gap-x-8 gap-y-2 text-[1.05rem]">
        <dt className="text-ink-soft">Cleared</dt>
        <dd>
          {receipt.paidAt === null ? (
            'The date is not recorded.'
          ) : (
            <time dateTime={paymentDate(receipt.paidAt)}>{paymentDate(receipt.paidAt)}</time>
          )}
        </dd>
        {receipt.status === 'reversed' && (
          <>
            <dt className="text-ink-soft">Status</dt>
            <dd>Reversed by PayPal</dd>
          </>
        )}
        <dt className="text-ink-soft">Invoice</dt>
        <dd className="break-all">{receipt.invoiceId}</dd>
        <dt className="text-ink-soft">Added</dt>
        <dd>{plural(receipt.days, 'day')} of the boosted allowance</dd>
      </dl>
      <p className="mt-8 text-[1rem]">{NOT_A_TAX_DOCUMENT}</p>
      <p className="mt-1 text-[1rem]">{NOT_REFUNDABLE}</p>
      <div className="receipt-print-button mt-8">
        <button type="button" className="pen-button pen-button-small" onClick={() => window.print()}>
          Print or save as PDF
        </button>
        <p className="mt-2 text-[0.9rem] text-ink-soft">{PRINT_DIALOG_LINE}</p>
      </div>
    </article>
  );
}
