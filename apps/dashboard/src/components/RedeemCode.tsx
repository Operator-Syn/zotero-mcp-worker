import { useEffect, useRef, useState } from 'react';
import type { ConnectApi } from '~/lib/api';
import { chargedAmount } from '~/lib/payments';
import { boostLine } from './UsagePanel';

/** What the panel last heard. Every sentence but `failed`'s own is the server's, or built from the server's figures. */
type Outcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'working' }
  | { readonly kind: 'redeemed'; readonly amount: string; readonly boostUntil: number }
  | { readonly kind: 'error'; readonly message: string };

interface RedeemCodeProps {
  readonly api: ConnectApi;
  /** A code was spent: the statement asks for itself again. */
  readonly onRedeemed: () => void;
  /** The session ended: the page, not the panel, says so. */
  readonly onSignedOut: (message: string) => void;
}

/**
 * Spend a donation code (issue #279). A payment that came by a channel with no field for the buyer's account is turned
 * into a code by the operator; the person types it here while signed in, and the session says whose account it is for.
 *
 * The code is secret-like while it sits in the field, so it is held the way the Zotero key is: in an uncontrolled
 * input, read once when the button is pressed and sent in the body of one `POST`, then cleared. No state holds it, and
 * it is never in storage, a cookie, a URL, a log or a query cache. A refusal keeps the text in the field so a typo can
 * be mended rather than typed again. It is a button and a `fetch`, never a native form submit (`form-action 'none'`).
 */
export function RedeemCode({ api, onRedeemed, onSignedOut }: RedeemCodeProps) {
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'none' });
  const field = useRef<HTMLInputElement>(null);
  // Held in refs so a parent that passes new functions each render cannot disturb a request in flight.
  const redeemed = useRef(onRedeemed);
  redeemed.current = onRedeemed;
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;

  // Leaving the page is walking away from a secret in a field.
  useEffect(() => {
    const input = field.current;
    return () => {
      if (input !== null) input.value = '';
    };
  }, []);

  async function press() {
    const input = field.current;
    if (input === null || outcome.kind === 'working') return;
    const code = input.value;
    if (code.trim() === '') return;

    setOutcome({ kind: 'working' });
    const result = await api.redeem(code);
    switch (result.kind) {
      case 'signed-out':
        input.value = '';
        signedOut.current(result.message);
        return;
      case 'refused':
      case 'failed':
        setOutcome({ kind: 'error', message: result.message });
        return;
      case 'redeemed':
        input.value = '';
        setOutcome({ kind: 'redeemed', amount: result.amount, boostUntil: result.boostUntil });
        redeemed.current();
    }
  }

  const working = outcome.kind === 'working';
  const boost = outcome.kind === 'redeemed' ? boostLine(outcome.boostUntil, Date.now()) : null;

  return (
    <section aria-labelledby="redeem-title" className="mt-8 max-w-xl">
      <h2 id="redeem-title" className="font-serif text-[1.3rem] font-bold">
        Redeem a code
      </h2>
      <p className="mt-2 text-[0.95rem] text-ink-soft">
        If you were given a code for a payment made another way, enter it here. It works like a password: it is used
        once and then it is spent.
      </p>
      <label htmlFor="redeem-code" className="mt-4 block font-pen text-[1.6rem] leading-none text-blue-pen">
        Code
      </label>
      <input
        id="redeem-code"
        ref={field}
        type="text"
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="characters"
        readOnly={working}
        aria-invalid={outcome.kind === 'error'}
        aria-describedby="redeem-outcome"
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void press();
          }
        }}
        className="mt-2 block w-full border-0 border-b-2 border-ink bg-transparent px-1 py-2 font-code text-[0.95rem] text-ink focus:outline-none focus-visible:border-blue-pen"
      />
      <button
        type="button"
        disabled={working}
        onClick={() => void press()}
        className="pen-button pen-button-small mt-4"
      >
        {working ? 'Redeeming…' : 'Redeem'}
      </button>
      <div id="redeem-outcome" className="mt-3">
        {outcome.kind === 'error' && (
          <p role="alert" className="text-[1.05rem] text-red-pen">
            {outcome.message}
          </p>
        )}
        {outcome.kind === 'redeemed' && (
          <p role="status" className="text-[1.05rem] text-ink">
            Code redeemed, worth {chargedAmount(outcome.amount)}.{boost === null ? '' : ` ${boost}`}
          </p>
        )}
      </div>
    </section>
  );
}
