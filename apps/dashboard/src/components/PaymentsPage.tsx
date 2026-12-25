import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { ConnectApi, Payment } from '~/lib/api';
import {
  chargedAmount,
  hasReceipt,
  paymentDate,
  paymentDateLabel,
  paymentStatusSentence,
  receiptPath,
} from '~/lib/payments';
import { useRefetchOnFocus } from '~/lib/useRefetchOnFocus';
import { Colophon } from './Colophon';
import { Masthead } from './Masthead';
import { SquiggleMark } from './marks';
import { RedeemCode } from './RedeemCode';
import { Sheet } from './Sheet';

/** What the query holds: the rows known so far, newest first, and the cursor for the page after the oldest of them. */
type Statement =
  | {
      readonly kind: 'listed';
      readonly payments: readonly Payment[];
      readonly nextCursor: string | null;
      /** Whose statement it is; null when the server named nobody. */
      readonly email: string | null;
    }
  | { readonly kind: 'signed-out'; readonly message: string };

/** The page is in exactly one of these. Nothing is shown that the server did not say. */
type View =
  | { readonly phase: 'checking' }
  | { readonly phase: 'signed-out'; readonly message: string }
  | { readonly phase: 'unavailable'; readonly message: string }
  | {
      readonly phase: 'listed';
      readonly payments: readonly Payment[];
      readonly nextCursor: string | null;
      readonly email: string | null;
      readonly more: 'idle' | 'working' | { readonly failed: string };
    };

interface PaymentsPageProps {
  readonly api: ConnectApi;
  /** Where "Sign in with Google" goes. */
  readonly signInHref: string;
}

const LINK = 'underline decoration-blue-pen decoration-2 underline-offset-4';
/** A link that stands on a line of its own is a target, not a word in a sentence, so it is 44px tall. */
const LONE_LINK = `inline-flex min-h-11 items-center ${LINK}`;

/** How often the statement is asked for again, only while a payment is still waiting at PayPal. */
const POLL_MS = 5000;
const QUERY_KEY = ['payments'] as const;

function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;
}

/** The instant a row shows and is ordered by: an invoice's `createdAt`, a code's `redeemedAt`. */
function statementInstant(payment: Payment): number {
  return payment.rail === 'code' ? payment.redeemedAt : payment.createdAt;
}

/** The server puts PayPal before code at one instant, so a merged refetch keeps that order. */
function railRank(payment: Payment): number {
  return payment.rail === 'PayPal' ? 1 : 0;
}

/** Newest first, the order the server sends: instant, then rail, then invoice id, all descending. */
function newestFirst(a: Payment, b: Payment): number {
  const instant = statementInstant(b) - statementInstant(a);
  if (instant !== 0) return instant;
  const rail = railRank(b) - railRank(a);
  if (rail !== 0) return rail;
  if (a.rail === 'PayPal' && b.rail === 'PayPal') {
    return a.invoiceId < b.invoiceId ? 1 : a.invoiceId > b.invoiceId ? -1 : 0;
  }
  return 0;
}

/** A row's identity in the merged list: an invoice by its id, a code by its whole public row (it carries no id). */
function rowIdentity(payment: Payment): string {
  return payment.rail === 'PayPal' ? `PayPal:${payment.invoiceId}` : `code:${JSON.stringify(payment)}`;
}

/**
 * The rows of two answers as one list. A row in `fresh` replaces the same row in `known` (a changed invoice updates in
 * place); a row only `known` has stays (a page the reader paged to is not forgotten); a new row lands in its place.
 */
function mergeRows(known: readonly Payment[], fresh: readonly Payment[]): readonly Payment[] {
  const byId = new Map<string, Payment>();
  for (const row of known) byId.set(rowIdentity(row), row);
  for (const row of fresh) byId.set(rowIdentity(row), row);
  return [...byId.values()].sort(newestFirst);
}

/**
 * The cursor for what is older than the merged list: the cursor of whichever answer reached further back, so a refetch of
 * the first page never throws away the place the reader had paged to.
 */
function olderCursor(
  known: Extract<Statement, { kind: 'listed' }> | undefined,
  fresh: Extract<Statement, { kind: 'listed' }>,
) {
  const knownOldest = known?.payments.at(-1);
  const freshOldest = fresh.payments.at(-1);
  if (known === undefined || knownOldest === undefined) return fresh.nextCursor;
  if (freshOldest === undefined) return known.nextCursor;
  return newestFirst(knownOldest, freshOldest) > 0 ? known.nextCursor : fresh.nextCursor;
}

/**
 * The statement (issue #169): what the person paid, when, and what it bought.
 *
 * It is a page of its own at `/connect/payments`, not a drawer: the cabinet's drawer count is fixed by its Sculta source
 * and a sixth would have no home. The rows are the server's, in the server's order, and one list carries both rails: a
 * PayPal invoice and a redeemed code, each named by the rail beside its date. The date is formatted here, and the
 * amount, the currency, the status and the days are shown as sent. Nothing is added up: a donation buys time, so there is
 * no balance to show, and a sum of money would have to name its currency. A code row never shows the code, its hash or
 * its id, and only a PayPal row can carry a receipt.
 *
 * It keeps itself current (issue #183), because the payment happens in PayPal's tab and nothing there comes back here:
 * the first page is asked for again every five seconds while any row is `pending`, and when the window regains focus. The
 * QueryClient is made per instance, as `UsagePanel` does, so a server render never shares one between visitors.
 */
export function PaymentsPage({ api, signInHref }: PaymentsPageProps) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <StatementPage api={api} signInHref={signInHref} client={client} />
    </QueryClientProvider>
  );
}

function StatementPage({ api, signInHref, client }: PaymentsPageProps & { readonly client: QueryClient }) {
  const [more, setMore] = useState<'idle' | 'working' | { readonly failed: string }>('idle');

  const query = useQuery<Statement>({
    queryKey: QUERY_KEY,
    // Always the first page. What the reader has paged to is folded in from the cache after the answer arrives, so a
    // refetch that is in flight while "Show older payments" resolves loses neither.
    queryFn: async () => {
      const result = await api.getPayments();
      if (result.kind === 'signed-out') return { kind: 'signed-out', message: result.message };
      if (result.kind === 'failed') throw new Error(result.message);
      const known = client.getQueryData<Statement>(QUERY_KEY);
      const before = known?.kind === 'listed' ? known : undefined;
      return {
        kind: 'listed',
        payments: mergeRows(before?.payments ?? [], result.payments),
        // The cursor arithmetic reads only rows; the account travels with the answer.
        nextCursor: olderCursor(before, {
          kind: 'listed',
          payments: result.payments,
          nextCursor: result.nextCursor,
          email: result.email,
        }),
        email: result.email,
      };
    },
    // Only while something is waiting; a settled statement costs no requests.
    refetchInterval: (state) =>
      state.state.data?.kind === 'listed' && state.state.data.payments.some((row) => row.status === 'pending')
        ? POLL_MS
        : false,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

  // The library hears the tab becoming visible, not the window being focused; the hook covers the other half.
  useRefetchOnFocus(query.refetch);

  const view: View =
    query.data?.kind === 'listed'
      ? {
          phase: 'listed',
          payments: query.data.payments,
          nextCursor: query.data.nextCursor,
          email: query.data.email,
          more,
        }
      : query.data?.kind === 'signed-out'
        ? { phase: 'signed-out', message: query.data.message }
        : query.isError
          ? { phase: 'unavailable', message: query.error.message }
          : { phase: 'checking' };

  // Both panels on the statement share the one refetch and the one way back to the signed-out state.
  const refetchStatement = () => void client.refetchQueries({ queryKey: QUERY_KEY });
  const handSignedOut = (message: string) => client.setQueryData<Statement>(QUERY_KEY, { kind: 'signed-out', message });

  async function older() {
    if (view.phase !== 'listed' || view.nextCursor === null) return;
    setMore('working');
    const result = await api.getPayments(view.nextCursor);
    if (result.kind === 'listed') {
      client.setQueryData<Statement>(QUERY_KEY, (current) => {
        const held = current?.kind === 'listed' ? current.payments : [];
        return {
          kind: 'listed',
          payments: mergeRows(held, result.payments),
          nextCursor: result.nextCursor,
          email: result.email,
        };
      });
      setMore('idle');
    } else if (result.kind === 'signed-out') {
      client.setQueryData<Statement>(QUERY_KEY, { kind: 'signed-out', message: result.message });
    } else {
      setMore({ failed: result.message });
    }
  }

  return (
    <div className="flex min-h-dvh flex-col">
      {/* The statement names the account for the same reason the connect page does. */}
      <Masthead email={view.phase === 'listed' ? view.email : null} />
      <main id="main" className="mx-auto w-full max-w-[44rem] flex-1 px-5 py-14 lg:py-20">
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
            {view.phase === 'listed' && (
              <>
                <RedeemCode api={api} onRedeemed={refetchStatement} onSignedOut={handSignedOut} />
                <Statement view={view} onOlder={older} />
              </>
            )}
          </div>
        </Sheet>
        <p className="mt-3 text-[1rem]">
          <a href="/" className={LONE_LINK}>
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
        {view.payments.map((payment, index) => {
          const instant = statementInstant(payment);
          return (
            <li key={payment.rail === 'PayPal' ? payment.invoiceId : `code-${index}-${instant}`} className="py-4">
              <p className="flex items-baseline justify-between gap-x-4">
                <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <time className="text-[1.05rem] font-bold" dateTime={paymentDate(instant)}>
                    {paymentDateLabel(instant)}
                  </time>
                  <span className="text-[0.9rem] text-ink-soft">{payment.rail === 'PayPal' ? 'PayPal' : 'Code'}</span>
                </span>
                <span className="shrink-0 text-[1.05rem]">
                  {chargedAmount(payment.amount)} {payment.currency}
                </span>
              </p>
              <p className="mt-1 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 text-[0.95rem] text-ink-soft">
                <span>{paymentStatusSentence(payment.status)}</span>
                <span>{plural(payment.days, 'day')}</span>
              </p>
              {payment.rail === 'PayPal' && hasReceipt(payment.status) && (
                <p className="text-[0.95rem]">
                  <a href={receiptPath(payment.invoiceId)} className={LONE_LINK}>
                    Receipt
                  </a>
                </p>
              )}
            </li>
          );
        })}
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
