import { type FormEvent, useState } from 'react';
import { BOOST_MULTIPLIER } from '~/lib/allowance';
import type { ConnectApi } from '~/lib/api';
import { boostDaysAfter, DONATION_BOOST_DAYS, DONATION_MAX_AMOUNT, DONATION_MIN_AMOUNT } from '~/lib/donations';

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
 * The entrance to a donation (issue #151).
 *
 * Before the payment it says in numbers what the money buys, because the thank-you note inside the allowance drawer
 * explains that only afterwards: the multiple and the days come from the mirrored constants in `~/lib/donations` and
 * `~/lib/allowance`, never from a literal typed here.
 *
 * The amount is posted as the exact string the person typed, untouched: the route is the one that decides whether an
 * amount is one it accepts, and its refusal sentence is rendered verbatim rather than reworded here. The press itself
 * sends the person to the `payUrl` the route returned; nothing about the payment is drawn on this page.
 */
export function DonateControl({ api, topRule = true }: DonateControlProps) {
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (starting) return;
    const field = event.currentTarget.elements.namedItem('amount');
    if (!(field instanceof HTMLInputElement)) return;

    setStarting(true);
    setProblem(null);
    const result = await api.donate(field.value);
    if (result.kind === 'started') {
      // A resumed invoice (`reused: true`) is the same journey as a new one: the pending invoice is the intent, and the
      // person pays the same way. The button stays as it is, because the page is about to leave.
      window.location.assign(result.payUrl);
      return;
    }
    setStarting(false);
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
      <form onSubmit={(event) => void start(event)} className="mt-4 max-w-xl">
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
          readOnly={starting}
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
        <button type="submit" disabled={starting} className="pen-button pen-button-small mt-4">
          {starting ? 'Opening PayPal…' : 'Donate'}
        </button>
      </form>
      <p className="mt-3 max-w-xl text-[0.95rem] text-ink-soft">
        PayPal opens with the invoice already made out. Nothing is charged until you pay it there.
      </p>
    </div>
  );
}
