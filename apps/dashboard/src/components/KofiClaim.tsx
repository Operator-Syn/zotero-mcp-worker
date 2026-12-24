import { useEffect, useRef, useState } from 'react';
import type { ConnectApi } from '~/lib/api';
import { chargedAmount } from '~/lib/payments';
import { boostLine } from './UsagePanel';

/** What the panel last heard. Every sentence but `failed`'s own and the empty-claim one is the server's, or built from its figures. */
type Outcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'working' }
  | { readonly kind: 'claimed'; readonly amounts: readonly string[]; readonly boostUntil: number | null }
  | { readonly kind: 'error'; readonly message: string };

interface KofiClaimProps {
  readonly api: ConnectApi;
  /** A donation was claimed: the statement asks for itself again. */
  readonly onClaimed: () => void;
  /** The session ended: the page, not the panel, says so. */
  readonly onSignedOut: (message: string) => void;
}

/** The money strings as a person reads them: one amount, or several joined with "and". */
function amountsWorth(amounts: readonly string[]): string {
  const stated = amounts.map(chargedAmount);
  if (stated.length === 1) return stated[0] ?? '';
  return `${stated.slice(0, -1).join(', ')} and ${stated[stated.length - 1] ?? ''}`;
}

/**
 * Claim a Ko-fi donation by email (issue #288). Ko-fi has no field for the buyer's account, so the payment is recorded
 * with the email the supporter chose to share; on opening the statement the page asks the server to bind whatever is
 * pending for this account's own Google-verified address, and the field below is for a different address used on Ko-fi.
 *
 * The background ask runs once per page load and is invisible when it finds nothing or fails: a non-donor sees no
 * message, and there is no copy for a check nobody asked for. Only the field's press reports its own failure. The typed
 * email is held the way the redeem code is: in an uncontrolled input, read once when the button is pressed, sent in the
 * body of one `POST`, then cleared. No state holds it, and it is never in storage, a cookie, a URL, a log or a query
 * cache. It is a button and a `fetch`, never a native form submit (`form-action 'none'`).
 */
export function KofiClaim({ api, onClaimed, onSignedOut }: KofiClaimProps) {
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'none' });
  const field = useRef<HTMLInputElement>(null);
  // One background claim per mount: a re-render or new callback props must never fire a second request.
  const asked = useRef(false);
  // Held in refs so a parent that passes new functions each render cannot disturb a request in flight.
  const claimed = useRef(onClaimed);
  claimed.current = onClaimed;
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;

  // Leaving the page is walking away from an address in a field.
  useEffect(() => {
    const input = field.current;
    return () => {
      if (input !== null) input.value = '';
    };
  }, []);

  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void (async () => {
      const result = await api.claimKofi();
      switch (result.kind) {
        case 'signed-out':
          signedOut.current(result.message);
          return;
        case 'claimed':
          if (result.amounts.length === 0) return;
          setOutcome({ kind: 'claimed', amounts: result.amounts, boostUntil: result.boostUntil });
          claimed.current();
          return;
        case 'refused':
        case 'failed':
          // The background check is silent on failure: there is no copy for a check nobody asked for, and a press of the
          // field below reports its own failure in the page's words.
          return;
      }
    })();
  }, [api]);

  async function press() {
    const input = field.current;
    if (input === null || outcome.kind === 'working') return;
    const email = input.value.trim();
    if (email === '') return;

    setOutcome({ kind: 'working' });
    const result = await api.claimKofi(email);
    switch (result.kind) {
      case 'signed-out':
        input.value = '';
        signedOut.current(result.message);
        return;
      case 'refused':
      case 'failed':
        setOutcome({ kind: 'error', message: result.message });
        return;
      case 'claimed':
        if (result.amounts.length === 0) {
          setOutcome({ kind: 'error', message: 'No unclaimed Ko-fi donation matches that address.' });
          return;
        }
        input.value = '';
        setOutcome({ kind: 'claimed', amounts: result.amounts, boostUntil: result.boostUntil });
        claimed.current();
    }
  }

  const working = outcome.kind === 'working';
  const boost = outcome.kind === 'claimed' ? boostLine(outcome.boostUntil, Date.now()) : null;

  return (
    <section aria-labelledby="kofi-claim-title" className="mt-8 max-w-xl">
      <h2 id="kofi-claim-title" className="font-serif text-[1.3rem] font-bold">
        A Ko-fi donation
      </h2>
      <p className="mt-2 text-[0.95rem] text-ink-soft">
        A donation given on Ko-fi with this account’s Google address is linked as soon as this page opens.
      </p>
      <div id="kofi-claim-outcome" className="mt-3">
        {outcome.kind === 'error' && (
          <p role="alert" className="text-[1.05rem] text-red-pen">
            {outcome.message}
          </p>
        )}
        {outcome.kind === 'claimed' && (
          <p role="status" className="text-[1.05rem] text-ink">
            Ko-fi donation linked, worth {amountsWorth(outcome.amounts)}.{boost === null ? '' : ` ${boost}`}
          </p>
        )}
      </div>
      <p className="mt-4 text-[0.95rem] text-ink-soft">
        If you gave with a different email, enter the one you used on Ko-fi.
      </p>
      <label htmlFor="kofi-claim-email" className="mt-4 block font-pen text-[1.6rem] leading-none text-blue-pen">
        Ko-fi email
      </label>
      <input
        id="kofi-claim-email"
        ref={field}
        type="text"
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="none"
        readOnly={working}
        aria-invalid={outcome.kind === 'error'}
        aria-describedby="kofi-claim-outcome"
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
        {working ? 'Claiming…' : 'Claim donation'}
      </button>
    </section>
  );
}
