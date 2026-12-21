import type { Usage } from '~/lib/api';
import { boostLine } from './UsagePanel';

interface BoostThanksProps {
  readonly usage: Usage;
  readonly now: number;
}

/**
 * The thank-you a donation earns, while it is live (issue #131).
 *
 * A donation used to land as one small status sentence in the corner of the drawer. This is the same news, handed over
 * rather than reported: a note on gold-edged paper, tilted like the rest of the desk, with a wax seal stamped "2 x" and
 * the person's own numbers from `GET /connect/usage` — what is left to spend, and that the everyday allowance returns
 * afterwards. The end date and the days left are `boostLine`'s (issue #110), not a second copy of that arithmetic.
 *
 * Nothing here is drawn when the boost has ended: a thank-you for something that has finished is not one, and the ended
 * state keeps #110's plain sentence in the panel below.
 */
export function BoostThanks({ usage, now }: BoostThanksProps) {
  const when = boostLine(usage.boostUntil, now);
  if (when === null || usage.boostUntil === null || usage.boostUntil <= now) return null;
  return (
    <aside className="thanks" aria-labelledby="thanks-title">
      <span className="thanks-seal" aria-hidden="true">
        2&times;
      </span>
      <p className="thanks-kicker">with thanks</p>
      <h3 id="thanks-title" className="thanks-title">
        Thank you.
      </h3>
      <p className="thanks-body">
        Your donation doubled today&rsquo;s allowance. You still have{' '}
        <strong>{usage.remaining.toLocaleString()}</strong> {usage.remaining === 1 ? 'request' : 'requests'} and{' '}
        <strong>{usage.pagesRemaining.toLocaleString()}</strong>{' '}
        {usage.pagesRemaining === 1 ? 'scanned page' : 'scanned pages'} to spend; the everyday allowance is back when it
        ends.
      </p>
      <p className="thanks-when">{when}</p>
      <p className="thanks-sign">— from the desk at Eisora</p>
    </aside>
  );
}
