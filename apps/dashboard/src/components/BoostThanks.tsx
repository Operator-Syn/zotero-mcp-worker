import { useId } from 'react';
import { everydayLimit } from '~/lib/allowance';
import type { Usage } from '~/lib/api';
import { boostLine } from './UsagePanel';

interface BoostThanksProps {
  readonly usage: Usage;
  readonly now: number;
}

/**
 * The thank-you a donation earns, while it is live (issues #131, #143).
 *
 * A donation used to land as one small status sentence in the corner of the drawer. This is the same news, handed over
 * rather than reported: a note on gold-edged paper, tilted like the rest of the desk, with a printed stamp and the person's
 * own numbers from `GET /connect/usage`. The sentence says what changed in numbers (what a day allows now, and what it goes
 * back to), and what is left says it is one pool: requests, or scanned pages, or a mix, never two budgets. The end date and
 * the days left are `boostLine`'s (issue #110), not a second copy of that arithmetic.
 *
 * Nothing here is drawn when the boost has ended: a thank-you for something that has finished is not a thank-you, and the
 * ended state keeps #110's plain sentence in the panel below.
 */
export function BoostThanks({ usage, now }: BoostThanksProps) {
  const when = boostLine(usage.boostUntil, now);
  if (when === null || usage.boostUntil === null || usage.boostUntil <= now) return null;
  return (
    <aside className="thanks" aria-labelledby="thanks-title">
      <Stamp />
      <p className="thanks-kicker">with thanks</p>
      <h3 id="thanks-title" className="thanks-title">
        Thank you.
      </h3>
      <p className="thanks-body">
        Your donation doubled your daily allowance: <strong>{usage.limit.toLocaleString()}</strong> requests a day
        instead of <strong>{everydayLimit(usage.limit).toLocaleString()}</strong>, until the date below.{' '}
        {usage.remaining === 0 ? (
          "Nothing is left of today's."
        ) : (
          <>
            Left today: <strong>{usage.remaining.toLocaleString()}</strong>{' '}
            {usage.remaining === 1 ? 'request' : 'requests'}, or{' '}
            <strong>{usage.pagesRemaining.toLocaleString()}</strong>{' '}
            {usage.pagesRemaining === 1 ? 'scanned page' : 'scanned pages'}, or a mix.
          </>
        )}
      </p>
      <p className="thanks-when">{when}</p>
      <p className="text-[0.95rem]">
        <a
          href="/connect/payments"
          className="inline-flex min-h-11 items-center underline decoration-blue-pen decoration-2 underline-offset-4"
        >
          See what you have paid
        </a>
      </p>
      <p className="thanks-sign">— from the desk at Eisora</p>
    </aside>
  );
}

/**
 * A rubber stamp struck on the paper: two rings in red ink, a bold "2×" set large enough to read across a room, and what it
 * is for above and below it. Flat on purpose. A stamp is an impression, so it is honestly two-dimensional, and the wax seal
 * that is genuinely three-dimensional is modelled in Sculta and stands on the cabinet (issue #140); this page does not fake
 * a solid object with gradients. The edge is roughened a hair with a turbulence filter so it reads as ink and not as a
 * vector, and the whole thing is decoration for the eye: the meaning is in the sentence beside it.
 */
function Stamp() {
  const filter = useId();
  return (
    <span className="thanks-stamp" aria-hidden="true">
      <svg viewBox="0 0 100 100" focusable="false" role="presentation">
        <defs>
          <filter id={filter} x="-5%" y="-5%" width="110%" height="110%">
            <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7" result="grain" />
            <feDisplacementMap in="SourceGraphic" in2="grain" scale="1.6" />
          </filter>
        </defs>
        <g filter={`url(#${filter})`}>
          <circle cx="50" cy="50" r="46" className="thanks-stamp-ring" />
          <circle cx="50" cy="50" r="40" className="thanks-stamp-ring-thin" />
          <text x="50" y="28" textAnchor="middle" className="thanks-stamp-word">
            donor
          </text>
          <text x="50" y="63" textAnchor="middle" className="thanks-stamp-mark">
            2&times;
          </text>
          <text x="50" y="80" textAnchor="middle" className="thanks-stamp-word">
            boost
          </text>
        </g>
      </svg>
    </span>
  );
}
