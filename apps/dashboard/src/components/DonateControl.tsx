import { type FormEvent, useRef, useState } from 'react';
import { BOOST_MULTIPLIER } from '~/lib/allowance';
import type { ConnectApi } from '~/lib/api';
import {
  boostDaysAfter,
  DONATION_BOOST_DAYS,
  DONATION_MAX_AMOUNT,
  DONATION_MIN_AMOUNT,
  KOFI_DONATION_MIN_AMOUNT,
  KOFI_PAGE_URL,
} from '~/lib/donations';

interface DonateControlProps {
  readonly api: ConnectApi;
  /**
   * Whether to draw the dashed rule above itself. True in the allowance drawer, where the control closes a panel that
   * holds other things; false at the head of its own floating panel, where a rule would separate it from nothing.
   *
   * It lives here rather than as a rule on the container because the utility classes that draw the border are in a later
   * cascade layer than a plain selector, so an override in `app.css` loses whatever its specificity. Found by measuring
   * the built stylesheet in a browser; the override looked correct and did nothing.
   */
  readonly topRule?: boolean;
}

/**
 * Where the press has got to.
 *
 * `waiting` is the state a donation leaves this page in, and it exists because of what PayPal cannot do: an invoice is
 * a document, not a checkout, so it carries no return URL and the donor's browser is never sent back. The page that
 * asked for the invoice is therefore the only thing that will ever tell the donor the boost landed, which means it has
 * to still be there when they return to the tab.
 */
type Phase = 'ready' | 'starting' | 'waiting';

/** The two ways to give (issue #309). Neither is chosen to begin with: the panel offers the options and waits. */
type Method = 'paypal' | 'kofi';

/**
 * What the page says about an invoice that is already over (issue #165).
 *
 * None of these answers carries a `payUrl`, because there is nothing left to pay: the route sends `paid`, `reversed` or
 * `cancelled` when the key names an invoice that has moved on. `paid` and `reversed` are the money having gone through
 * and, in the second case, PayPal having taken it back; `cancelled` is an invoice that expired unpaid, which is the one
 * case where pressing the button again is exactly what the person should do.
 */
const SETTLED_NEWS: Readonly<Record<'paid' | 'reversed' | 'cancelled', string>> = {
  paid: 'That invoice had already gone through, so there is nothing left to pay.',
  reversed: 'That invoice had already gone through and PayPal has since reversed it, so there is nothing left to pay.',
  cancelled: 'That link expired before it was paid. Pressing Donate again starts a new one.',
};

/**
 * Sends the tab the press opened to `payUrl`, and says whether that worked.
 *
 * `opener` is severed before the invoice loads, so the PayPal page cannot reach back into this one. The assignment is
 * guarded because the visitor is free to close a blank tab they never asked for, and that closed window throws here
 * rather than failing silently.
 */
function sendToInvoice(tab: Window | null, payUrl: string): boolean {
  if (tab === null) return false;
  try {
    tab.opener = null;
    tab.location.assign(payUrl);
    return true;
  } catch {
    return false;
  }
}

/**
 * The entrance to a donation (issues #151, #157).
 *
 * Before the payment it says in numbers what the money buys, because the thank-you note inside the allowance drawer
 * explains that only afterwards: the multiple and the days come from the mirrored constants in `~/lib/donations` and
 * `~/lib/allowance`, never from a literal typed here.
 *
 * The amount is posted as the exact string the person typed, untouched: the route is the one that decides whether an
 * amount is one it accepts, and its refusal sentence is rendered verbatim rather than reworded here.
 *
 * The press opens the `payUrl` the route answered in a new tab and leaves this page where it is (issue #157).
 * Navigating this tab used to be the whole journey, and it took the dashboard with it — so the drawer that shows the
 * grant, which polls `GET /connect/usage` every five seconds, was gone by the time there was anything to show, and
 * PayPal never sends the donor back to rebuild it. The page now stays and its own poll is what announces the
 * donation. A blocked popup, or a tab the visitor closed before the route answered, falls back to this tab: the
 * invoice has to stay reachable either way.
 *
 * A press is one intent, and the key it mints is what says so (issue #165). The invoice that key names is the answer to
 * the press and to any retry of it; once the route says that invoice is over — paid, reversed or expired unpaid — there
 * is no `payUrl` to open and the page says what became of it, because handing someone an address that takes no money is
 * the failure this replaced.
 */
export function DonateControl({ api, topRule = true }: DonateControlProps) {
  const [phase, setPhase] = useState<Phase>('ready');
  const [method, setMethod] = useState<Method | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [news, setNews] = useState<string | null>(null);
  /**
   * The key naming the intent behind the press in flight (issue #165).
   *
   * A ref, and minted on the press rather than during a render: a value minted in a render is a new value on every
   * render, which would make a retry of the same press look like a second donation — the exact defect the key exists to
   * remove. Nothing is drawn from it, so nothing breaks when it changes without a render. It is released only once the
   * invoice it names has been settled, because until then the invoice *is* the intent: a second press reopens it rather
   * than asking PayPal for another one.
   */
  const intent = useRef<string | null>(null);

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // The form is hidden under Ko-fi, so this cannot be reached from there; the guard keeps Ko-fi from ever sending an
    // amount or minting a key should it be.
    if (method !== 'paypal' || phase === 'starting') return;
    const field = event.currentTarget.elements.namedItem('amount');
    if (!(field instanceof HTMLInputElement)) return;

    if (intent.current === null) intent.current = crypto.randomUUID();
    const idempotencyKey = intent.current;

    setPhase('starting');
    setProblem(null);
    setNews(null);
    // Opened here, inside the click, and pointed at the invoice only once the route has answered: a window opened
    // after an `await` has lost the gesture that allows it, and the browser blocks it as a popup.
    const tab = window.open('', '_blank');
    const result = await api.donate(field.value, idempotencyKey);
    if (result.kind === 'started' && result.status === 'pending') {
      // A resumed invoice (`reused: true`) reaches exactly this: the pending invoice is the intent, and the person
      // pays the same way. The key stays held, so the next press reopens this invoice instead of making another.
      if (sendToInvoice(tab, result.payUrl)) {
        setPhase('waiting');
        return;
      }
      window.location.assign(result.payUrl);
      return;
    }
    if (result.kind === 'started') {
      // The invoice is over, so the intent is over: the key is released and the next press is a new donation rather
      // than a second look at this one. There was no address to pay at, so the tab the press opened is closed again.
      intent.current = null;
      tab?.close();
      setPhase('ready');
      setNews(SETTLED_NEWS[result.status]);
      return;
    }
    // Nothing was started, so the blank tab this press opened is closed rather than left on screen. The key is kept:
    // a refusal or a failure made no invoice, so the next press is still the same intent and must not become a second.
    tab?.close();
    setPhase('ready');
    setProblem(result.message);
  }

  return (
    <div className={topRule ? 'mt-6 border-t-2 border-dashed border-ink/30 pt-5' : undefined}>
      {/* A paragraph, not a heading: the drawer's own heading is the only one a screen reader announces for the tab, and
          `tests/jsdom/drawers.test.tsx` reads that tab by the one heading the drawer holds. */}
      <p className="font-serif text-[1.15rem] font-bold">A donation</p>
      <p className="mt-2 max-w-xl text-[1.05rem] text-ink">
        {BOOST_MULTIPLIER}× your daily allowance for {DONATION_BOOST_DAYS} days. A second donation adds{' '}
        {boostDaysAfter(1)} more days.
      </p>
      {/* A native radio group: a fieldset named by its legend, which arrow keys move through without any script. It is
          locked while a PayPal invoice is being made, so the press in flight cannot be orphaned by a switch. */}
      <fieldset className="mt-4 max-w-xl border-0 p-0" disabled={phase === 'starting'}>
        <legend className="font-pen text-[1.6rem] leading-none text-blue-pen">Give with</legend>
        <div className="mt-1 flex gap-6">
          <label htmlFor="donate-method-paypal" className="flex min-h-11 items-center gap-2 text-[1.05rem] text-ink">
            <input
              id="donate-method-paypal"
              type="radio"
              name="donate-method"
              value="paypal"
              checked={method === 'paypal'}
              onChange={() => setMethod('paypal')}
              className="accent-blue-pen"
            />
            PayPal
          </label>
          <label htmlFor="donate-method-kofi" className="flex min-h-11 items-center gap-2 text-[1.05rem] text-ink">
            <input
              id="donate-method-kofi"
              type="radio"
              name="donate-method"
              value="kofi"
              checked={method === 'kofi'}
              onChange={() => setMethod('kofi')}
              className="accent-blue-pen"
            />
            Ko-fi
          </label>
        </div>
      </fieldset>
      {method === null && <p className="mt-1 max-w-xl text-[1.05rem] text-ink">Choose one of the two ways to give.</p>}
      {/* Hidden rather than unmounted under Ko-fi, so an amount already typed survives a switch back. The amount belongs
          to PayPal alone: Ko-fi's own page decides what is given. */}
      <form onSubmit={(event) => void start(event)} hidden={method !== 'paypal'} className="mt-4 max-w-xl">
        <label htmlFor="donate-amount" className="font-pen text-[1.6rem] leading-none text-blue-pen">
          Amount in US dollars
        </label>
        <input
          id="donate-amount"
          name="amount"
          // A text field, not a number one: the value has to reach the route exactly as typed, and a number field is
          // free to normalise it. `inputMode` still raises the numeric keyboard on a phone.
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          readOnly={phase === 'starting'}
          aria-invalid={problem !== null}
          aria-describedby={problem === null ? 'donate-range' : 'donate-range donate-error'}
          className="mt-2 block w-full border-0 border-b-2 border-ink bg-transparent px-1 py-2 text-[1.05rem] text-ink focus:outline-none focus-visible:border-blue-pen"
        />
        <p id="donate-range" className="mt-3 text-[0.95rem] text-ink-soft">
          {`From $${DONATION_MIN_AMOUNT} to $${DONATION_MAX_AMOUNT}.`}
        </p>
        {problem !== null && (
          <p id="donate-error" role="alert" className="mt-3 text-[1.05rem] text-red-pen">
            {problem}
          </p>
        )}
        <button type="submit" disabled={phase === 'starting'} className="pen-button pen-button-small mt-4">
          {phase === 'starting' ? 'Opening PayPal…' : phase === 'waiting' ? 'Open PayPal again' : 'Donate'}
        </button>
      </form>
      {/* The news that this page is still watching. `role="status"` is what makes it spoken on arrival instead of a
          paragraph that quietly appeared. */}
      {method === 'paypal' && phase === 'waiting' && (
        <p role="status" className="mt-3 max-w-xl text-[1.05rem] text-ink">
          PayPal opened in another tab. This page updates by itself when the payment is confirmed, so leaving it open is
          enough.
        </p>
      )}
      {/* The news that this intent's invoice is already over. `role="status"` is what makes it spoken on arrival rather
          than a paragraph that quietly appeared, and it is not an alert: nothing failed and there is nothing to correct. */}
      {method === 'paypal' && news !== null && (
        <p role="status" className="mt-3 max-w-xl text-[1.05rem] text-ink">
          {news}
        </p>
      )}
      {method === 'kofi' && (
        <div className="mt-4 max-w-xl">
          <p className="text-[1.05rem] text-ink">
            Ko-fi’s own page sets the amount, so there is none to enter here. A donation counts when it is at least $
            {KOFI_DONATION_MIN_AMOUNT} in US dollars.
          </p>
          <a
            href={KOFI_PAGE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="pen-button pen-button-small mt-4 no-underline"
          >
            Open Ko-fi
          </a>
          <p className="mt-4 font-serif text-[1.05rem] font-bold">After you pay</p>
          <ol className="mt-2 list-decimal pl-6 text-[1.05rem] text-ink">
            <li>Pay on Ko-fi, using the email that should receive the code.</li>
            <li>An email with a code is sent to that address.</li>
            <li>
              Come back to{' '}
              <a href="/connect/payments" className="underline decoration-blue-pen decoration-2 underline-offset-4">
                Payments
              </a>{' '}
              and enter that code.
            </li>
            <li>The donation then appears in your statement.</li>
          </ol>
        </div>
      )}
    </div>
  );
}
