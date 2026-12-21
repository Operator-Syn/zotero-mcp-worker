import { useEffect, useState } from 'react';
import type { ConnectApi, Payment } from '~/lib/api';
import { paymentDate, paymentStatusSentence } from '~/lib/payments';
import { Colophon } from './Colophon';
import { Masthead } from './Masthead';
import { SquiggleMark } from './marks';
import { Sheet } from './Sheet';

/** The page is in exactly one of these. Nothing is shown that the server did not say. */
type View =
  | { readonly phase: 'checking' }
  | { readonly phase: 'signed-out'; readonly message: string }
  | { readonly phase: 'unavailable'; readonly message: string }
  | {
      readonly phase: 'listed';
      readonly payments: readonly Payment[];
      readonly nextCursor: string | null;
      readonly more: 'idle' | 'working' | { readonly failed: string };
    };

interface PaymentsPageProps {
  readonly api: ConnectApi;
  /** Where "Sign in with Google" goes. */
  readonly signInHref: string;
}

const LINK = 'underline decoration-blue-pen decoration-2 underline-offset-4';

function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * The statement (issue #169): what the person paid, when, and what it bought.
 *
 * It is a page of its own at `/connect/payments`, not a drawer: the cabinet's drawer count is fixed by its Sculta source
 * and a sixth would have no home. The rows are the server's, in the server's order; the date is formatted here, and the
 * amount, the currency, the status and the days are shown as sent. Nothing is added up: a donation buys time, so there is
 * no balance to show, and a sum of money would have to name its currency.
 */
export function PaymentsPage({ api, signInHref }: PaymentsPageProps) {
  const [view, setView] = useState<View>({ phase: 'checking' });

  useEffect(() => {
    let current = true;
    void api.getPayments().then((result) => {
      if (!current) return;
      if (result.kind === 'signed-out') setView({ phase: 'signed-out', message: result.message });
      else if (result.kind === 'failed') setView({ phase: 'unavailable', message: result.message });
      else setView({ phase: 'listed', payments: result.payments, nextCursor: result.nextCursor, more: 'idle' });
    });
    return () => {
      current = false;
    };
  }, [api]);

  async function older() {
    if (view.phase !== 'listed' || view.nextCursor === null) return;
    const { payments, nextCursor } = view;
    setView({ ...view, more: 'working' });
    const result = await api.getPayments(nextCursor);
    if (result.kind === 'listed') {
      setView({
        phase: 'listed',
        payments: [...payments, ...result.payments],
        nextCursor: result.nextCursor,
        more: 'idle',
      });
    } else if (result.kind === 'signed-out') {
      setView({ phase: 'signed-out', message: result.message });
    } else {
      setView({ phase: 'listed', payments, nextCursor, more: { failed: result.message } });
    }
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <Masthead />
      <main className="mx-auto w-full max-w-[44rem] flex-1 px-5 py-14 lg:py-20">
        <Sheet className="[--tilt:0.4deg] px-6 pb-10 pt-10 sm:px-10" tape={['top-right']}>
          <div key={view.phase} className="animate-rise" aria-busy={view.phase === 'checking'}>
            <h1 className="font-serif text-[clamp(1.9rem,4.4vw,2.9rem)] font-bold leading-[1.05] tracking-tight">
              Your payments
            </h1>
            <SquiggleMark className="mt-3 h-4 w-44 text-red-pen" />
            {view.phase === 'checking' && (
              <p role="status" data-needs-script className="mt-6 text-[1.1rem] text-ink-soft">
                Reading your payments…
              </p>
            )}
            {view.phase === 'signed-out' && (
              <>
                <p role="alert" className="mt-6 text-[1.1rem] text-red-pen">
                  {view.message}
                </p>
                <a href={signInHref} className="pen-button mt-8 no-underline">
                  Sign in with Google
                </a>
              </>
            )}
            {view.phase === 'unavailable' && (
              <p role="alert" className="mt-6 text-[1.1rem] text-red-pen">
                {view.message}
              </p>
            )}
            {view.phase === 'listed' && <Statement view={view} onOlder={older} />}
          </div>
        </Sheet>
        <p className="mt-6 text-[1rem]">
          <a href="/" className={LINK}>
            Back to Connect
          </a>
        </p>
      </main>
      <div className="mt-auto">
        <Colophon />
      </div>
    </div>
  );
}

function Statement({
  view,
  onOlder,
}: {
  readonly view: Extract<View, { phase: 'listed' }>;
  readonly onOlder: () => void;
}) {
  if (view.payments.length === 0) {
    return (
      <p className="mt-6 max-w-xl text-[1.1rem] text-ink-soft">
        You have not paid anything yet. The Support Eisora button at the bottom right of the{' '}
        <a href="/" className={LINK}>
          Connect page
        </a>{' '}
        is where a donation starts.
      </p>
    );
  }
  return (
    <>
      <p className="mt-6 max-w-xl text-[1.05rem] text-ink-soft">
        Newest first. Each donation buys the days beside it; the days are the whole of what a payment is worth here.
      </p>
      <ul className="mt-5 divide-y divide-ink/20 border-y border-ink/20">
        {view.payments.map((payment) => (
          <li key={payment.invoiceId} className="py-4">
            <p className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
              <time className="text-[1.05rem] font-bold" dateTime={paymentDate(payment.createdAt)}>
                {paymentDate(payment.createdAt)}
              </time>
              <span className="text-[1.05rem]">
                {payment.amount} {payment.currency}
              </span>
            </p>
            <p className="mt-1 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 text-[0.95rem] text-ink-soft">
              <span>{paymentStatusSentence(payment.status)}</span>
              <span>{plural(payment.days, 'day')}</span>
            </p>
          </li>
        ))}
      </ul>
      {view.nextCursor !== null && (
        <div className="mt-5">
          <button
            type="button"
            disabled={view.more === 'working'}
            onClick={onOlder}
            className="pen-button pen-button-small"
          >
            {view.more === 'working' ? 'Reading…' : 'Show older payments'}
          </button>
          {typeof view.more === 'object' && (
            <p role="alert" className="mt-3 text-red-pen">
              {view.more.failed}
            </p>
          )}
        </div>
      )}
    </>
  );
}
