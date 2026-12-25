# The removal link: `/email/unsubscribe/<token>`

Issue #136. `apps/mcp/src/email-unsubscribe.ts` owns one sessionless path that ends one class of mail for
one address. The rule it serves is in `packages/core/docs/09-email-classes.md`; the mailer that mints the
token and stores its hash is `packages/core/src/mail.ts`.

## Where it sits

`apps/mcp/src/index.ts` dispatches any path starting with `/email/unsubscribe/` beside `/files/<token>`,
before the `/mcp` bearer gate and before tenancy is read, and after the foreign-Origin check. It takes no
session, no bearer, no tenant and no CORS header, and it never reaches the tool surface. A browser that
follows the footer's link sends no `Origin`; the confirmation form POSTs to the same origin. Any foreign
`Origin` is the same `403` every other non-Connect path answers.

The token is `zmcpu_` plus 256 random bits in 43 unpadded base64url characters (49 characters in all). Only
its SHA-256 is stored, in `email_unsubscribe_tokens` with the canonical address and class; the route hashes
the path segment and looks that hash up. It is never logged, echoed or written into a response, and a path
segment longer than 200 characters is treated as an unknown token rather than hashed.

## The two moves

- **GET** shows one page: the sentence in `UNSUBSCRIBE_CONFIRM_TEXT` and a single button labelled
  `UNSUBSCRIBE_CONFIRM_ACTION` in a form whose `method="post"` posts back to the same URL. It changes no row.
  Email clients and link scanners that prefetch a GET therefore cannot unsubscribe anyone by accident.
- **POST** ends the class for the address the token names. If the consent row is `granted`, it runs the
  guarded withdrawal with `Date.now()` and `UNSUBSCRIBE_CONFIRM_TEXT` as `shown_text`; a repeat click changes
  nothing and keeps the first withdrawal's instant and wording. A token whose consent row is missing records
  a `withdrawn` decision for its address and class. Then it shows `UNSUBSCRIBE_DONE_TITLE` and
  `UNSUBSCRIBE_DONE_TEXT`.

## It is not an oracle for an address

A valid token, an unknown token, a malformed one and one whose class was already ended answer the same page
with the same `200` status on GET and POST; the page never names the address. An unknown token has no row to
change, so the POST is simply a no-op that still shows the done page. The one different answer is a database
fault: `503` with `Retry-After: 5`, because the removal did not happen and the person should try again, and
that text names no address either. Any method other than GET or POST is `405` with `Allow: GET, POST`.

Every response carries `cache-control: no-store`; the HTML pages also carry `x-content-type-options: nosniff`
and `referrer-policy: no-referrer`, so the token in the URL is not sent on to another site. The HTML has no
script, no remote asset and no external origin: its one inline `<style>` block uses `DESIGN.md`'s palette and
system fallbacks for its two fonts (no font is loaded), and draws the button as a circled word with hover,
`:focus-visible` and reduced-motion states.

## Tests

`apps/mcp/tests/unsubscribe.test.ts` drives the real Worker: the acceptance (footer link, GET confirmation,
POST withdrawal, the next marketing send refused with `reason: 'consent'`, logged as a failed `email_log` row
and a `console.error`, no provider call, then a transactional `key-added` still sent), the no-record and
already-withdrawn refusals, no-base config refusal, identical answers for valid and unknown tokens, the
repeat click, the method refusal and the `503` on a missing table. `packages/core/tests/email-consent.test.ts`
owns the schema, the canonical address, the non-empty shown text, the withdrawal guard and the token hash.
