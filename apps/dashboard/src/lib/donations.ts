/**
 * What a signed-in donation may ask for, mirrored from `packages/core/src/donations.ts`.
 *
 * This app imports nothing from `@zmcp/core`, so the floor and the ceiling the route enforces are copied here and
 * `tests/jsdom/donate.test.tsx` reads core's source and fails if the two disagree. A literal typed only in this app
 * is exactly the defect that test exists to catch: the page would offer an amount the route refuses, or hide one it
 * would accept, and nothing would say so. The route's own sentence on a refusal is still the server's, not this
 * module's.
 */
export const DONATION_MIN_AMOUNT = '1.25';
export const DONATION_MAX_AMOUNT = '500.00';

/**
 * How many days one donation boosts for, mirrored from `BOOST_DURATION_DAYS` in `packages/core/src/tenants.ts`
 * (read by the same test). The multiplier that goes with it is `BOOST_MULTIPLIER` in `~/lib/allowance`.
 */
export const DONATION_BOOST_DAYS = 30;

/**
 * The owner's Ko-fi page, which the donation panel opens in a new tab when a donor picks Ko-fi (issue #309).
 *
 * PROVISIONAL: the real page address is not recorded anywhere in this repository (Ko-fi answers a script with 403), so
 * this value awaits the owner's confirmation and must be checked before it ships. It is the only place the address is
 * written, and it is opened exactly as written: Ko-fi's hosted page chooses the amount and no prefill parameter is
 * documented, so nothing is ever appended to it.
 */
export const KOFI_PAGE_URL = 'https://ko-fi.com/eisora';

/**
 * The days of boost a number of donations buy, counted from the payment (rolling, not the calendar month).
 *
 * A donation that lands while a boost is live extends it rather than replacing it, which is why the days add up:
 * `boostDaysAfter(2)` is the sixty days two donations buy. Written here so the sentence the control shows before the
 * press is the repository's arithmetic and not a second literal in a component.
 */
export function boostDaysAfter(donations: number): number {
  if (!Number.isFinite(donations) || donations <= 0) return 0;
  return Math.floor(donations) * DONATION_BOOST_DAYS;
}
