import { useEffect, useState } from 'react';
import { CONTACT_EMAIL, PRODUCT_NAME } from '~/content/site';
import type { ConnectApi, ReceiptResult } from '~/lib/api';
import { chargedAmount, hasReceipt, paymentDate, paymentDateLabel } from '~/lib/payments';
import { Sheet } from './Sheet';

/** What the page says for a payment that never cleared. The receipt is for a transaction that happened. */
export const NO_RECEIPT_SENTENCE = 'This payment has no receipt, because it has not been paid.';

/**
 * The closing note, in the first person of the person behind the project: three short paragraphs. It thanks, says what a
 * donation does, and hopes. The receipt states no limits. That a donation is not refundable is in the terms
 * (`apps/landing`), where a person agrees to it, and nothing here says a donation is deductible, so there is nothing to
 * disclaim. Do not add a disclaimer back to this page.
 */
export const THANKS_LINE = 'Thank you for this.';
export const THANKS_HOPE = 'I hope the tool earns what you have put into it.';

/** What the donation did, from the receipt's own `days`: a row that bought nothing says nothing of a doubled allowance. */
export function thanksNote(days: number): string {
  const kept =
    'Eisora is a small project, and small projects live on exactly this kind of kindness. Your donation goes toward keeping it running \u2014 the servers, the storage, and the hours between';
  if (days < 1) return `${kept}.`;
  const span = days === 1 ? 'one day' : `the next ${days.toLocaleString()} days`;
  return `${kept} \u2014 and it buys a doubled allowance for ${span}.`;
}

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
  const ROW =
    'receipt-row grid grid-cols-1 items-baseline gap-x-8 gap-y-1 border-b border-ink/30 py-3 sm:grid-cols-[9rem_1fr]';
  const LABEL = 'receipt-label text-[0.95rem] text-ink-soft';
  return (
    <article aria-labelledby="receipt-title" className="receipt-doc">
      <header className="receipt-masthead flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b border-ink pb-4">
        <p className="font-serif text-[1.75rem] font-bold italic">{PRODUCT_NAME}</p>
        <p className="text-[0.95rem] text-ink-soft">{CONTACT_EMAIL}</p>
      </header>

      <section className="receipt-figure mt-10">
        <h1
          id="receipt-title"
          className="receipt-title font-serif text-[1.25rem] font-bold uppercase tracking-[0.12em]"
        >
          Receipt
        </h1>
        <p className="mt-3 flex flex-wrap items-baseline gap-x-4 font-serif font-bold leading-none">
          <span className="receipt-amount text-[3.75rem] tabular-nums sm:text-[5rem]">
            {chargedAmount(receipt.amount)}
          </span>
          <span className="receipt-currency text-[1.5rem] tracking-[0.08em] sm:text-[2rem]">{receipt.currency}</span>
        </p>
      </section>

      <dl className="receipt-facts mt-10 border-t border-ink text-[1.05rem]">
        <div className={ROW}>
          <dt className={LABEL}>Cleared</dt>
          <dd>
            {receipt.paidAt === null ? (
              'The date is not recorded.'
            ) : (
              <time dateTime={paymentDate(receipt.paidAt)}>{paymentDateLabel(receipt.paidAt)}</time>
            )}
          </dd>
        </div>
        {receipt.status === 'reversed' && (
          <div className={ROW}>
            <dt className={LABEL}>Status</dt>
            <dd>Reversed by PayPal</dd>
          </div>
        )}
        <div className={ROW}>
          <dt className={LABEL}>Invoice</dt>
          <dd className="receipt-invoice break-all font-code text-[1rem] tracking-[0.06em] tabular-nums">
            {receipt.invoiceId}
          </dd>
        </div>
        <div className={ROW}>
          <dt className={LABEL}>Added</dt>
          <dd>{plural(receipt.days, 'day')} of the boosted allowance</dd>
        </div>
      </dl>

      <section className="receipt-thanks mt-16">
        <p className="receipt-thanks-line font-serif text-[1.9rem] font-bold italic leading-snug text-balance">
          {THANKS_LINE}
        </p>
        <p className="receipt-thanks-note mt-5 max-w-[34rem] text-[1.1rem] leading-relaxed text-pretty">
          {thanksNote(receipt.days)}
        </p>
        <p className="receipt-thanks-hope mt-5 text-[1.05rem] italic text-ink-soft">{THANKS_HOPE}</p>
      </section>

      <p className="receipt-foot mt-16 border-t border-ink/30 pt-3 text-[0.9rem] text-ink-soft">
        Receipt issued by {PRODUCT_NAME} on {paymentDateLabel(Date.now())}.
      </p>

      <div className="receipt-print-button mt-8">
        <button type="button" className="pen-button pen-button-small" onClick={() => window.print()}>
          Print or save as PDF
        </button>
        <p className="mt-2 text-[0.9rem] text-ink-soft">{PRINT_DIALOG_LINE}</p>
      </div>
    </article>
  );
}
