# Ko-fi donations

Issue #278. `POST /kofi/webhook` (`handleKofiWebhook` in `src/kofi.ts`) turns a Ko-fi payment into a redeem code and mails it to the donor, so a person who paid does not wait for an operator to hand them one. The code is the one from #154 (`packages/core/src/donation-codes.ts`): the donor spends it while signed in, on the dashboard, and the session names the account. The mail is `docs/15-email.md` "The donation code for a Ko-fi payment". The table is `packages/core/docs/01-schema-and-migrations.md` "0023".

## What Ko-fi sends

`POST`, `application/x-www-form-urlencoded`, with **one field, `data`, whose value is a JSON string** (checked against Ko-fi's help article "Does Ko-fi have an API or webhook?" and its community field list on 2026-12-24). The fields the route reads: `verification_token`, `kofi_transaction_id`, `message_id`, `type` (`Donation`, `Subscription`, `Commission` or `Shop Order`), `amount` (a string such as `"3.00"`), `currency`, `from_name` and `email`. **`email` is present only when the supporter chose to share it**, so it may be absent or `null`.

Three facts shape the design:

- **There is no reference field**, so a Ko-fi payment cannot name a tenant. The code is the binding: it is minted for the payment and bound to an account only when it is spent.
- **There is no signature.** `verification_token` is a static shared secret inside the body. Whoever learns it can forge a donation, which is why it is a Worker secret, never logged, and compared in constant time.
- **Ko-fi retries until it is answered `200`, with the same `kofi_transaction_id`.** It fires on payments only: there is no refund and no membership-ended event, so there is nothing here that takes a boost back.

## The route

It sits beside `/paypal/webhook` in `src/index.ts`, before the bearer, tenancy and Origin branches: it is server-to-server, so it has no bearer, no session and no `Origin`. It names no tenant and **never calls PayPal or Zotero**; the only host it can reach is Mailjet, through `sendMail`. Only `POST`; anything else is `405` with `Allow: POST`.

In order, and each step ends the request when it fails:

1. **The secret.** `KOFI_WEBHOOK_TOKEN` is read first. Missing or empty answers `503 { error: 'not_configured' }` and touches nothing: an unset secret must never turn an absent token into a match. The secret is in `secrets.required`, so a deployment without it refuses to deploy; the runtime check is for the empty string a type cannot see.
2. **The body cap.** `MAX_EVENT_BYTES` (64 KiB, `src/donations.ts`, #207) is applied as the body arrives: `Content-Length` is read first, and the reader counts the bytes it actually receives, so a missing or understated header cannot stream past the cap. Over it is `413 { error: 'body_too_large' }` with nothing read further and no database access. (The reader is a copy of the PayPal route's, because that one is not exported; the constant is shared.)
3. **The shape.** `URLSearchParams` takes `data`, `JSON.parse` reads it, and it must be an object. Anything else is `400 { error: 'malformed_body' }`, no write.
4. **The token.** `401 { error: 'unauthorized' }` when `verification_token` is not a string equal to the secret. **The comparison hashes both with SHA-256 and folds the 32 bytes together with no early exit**, so the time does not depend on how much of a guess was right and the length of the real token is not leaked (hashing equalises the lengths first). There is no database write before this passes.
5. **The ids.** A delivery with no usable `kofi_transaction_id` or `message_id` (a non-empty string, at most 100 characters) is `400`: the payment cannot be deduplicated, so nothing may be minted for it.
6. **The record, the mint and the mail**, below.

## What grants

Only a payment that is all of these:

- `type === 'Donation'`. A membership, a commission and a shop order are not donations.
- `currency === DONATION_CURRENCY` (`USD`), exactly.
- An `amount` that `donationAmountAccepted` passes: a plain decimal at or above `DONATION_MIN_AMOUNT` and at or below `DONATION_MAX_AMOUNT`, compared as integers. **A payment over the ceiling is ignored the same as one under the floor**, because a code's value is the same constant for every amount and a donation that large is a conversation for the operator, not a Worker.
- A usable `email` (`isMailAddress`).

Anything else is recorded and answers `200`; Ko-fi must not retry it.

## The outcomes

Every delivery that passes the token leaves one `kofi_donations` row, keyed on `kofi_transaction_id`. The first delivery inserts it with `INSERT ... ON CONFLICT DO NOTHING RETURNING`; an empty answer means an earlier delivery owns the payment. Either way the route then reads the row and the row decides: a final outcome answers `200` with nothing new, and a `pending` or `mail_failed` one is this delivery's to work on.

| `outcome`          | Meaning                                                                                                        | Answer        | Retryable |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | ------------- | --------- |
| `ignored:type`     | Not a `Donation`                                                                                               | `200`         | no        |
| `ignored:currency` | Not `USD`                                                                                                      | `200`         | no        |
| `ignored:amount`   | Not a plain decimal inside the donation range                                                                  | `200`         | no        |
| `no_email`         | A qualifying donation with no address Ko-fi shared (or one the mailer would refuse); **nothing is minted**     | `200`         | no        |
| `pending`          | A qualifying donation with an address, row written, mint and mail not finished (or the Worker died in between) | (in progress) | yes       |
| `mail_failed`      | A code was minted and the mail did not go                                                                      | `500`         | yes       |
| `code_sent`        | The mail went                                                                                                  | `200`         | no        |

The bodies: `200 { received: true }` for every delivery that is final or succeeded; `500 { error: 'mail_failed' }` when a send failed; `500 { error: 'internal' }` for a database failure; `500 { error: 'unprocessable' }` for a retryable row that is not a mailable donation (a damaged row, which this route cannot produce); and the refusals above.

An ignored payment stores **no email and no name**. A `no_email` row keeps the display name and amount so the operator can find the payment. A qualifying donation with an address keeps both, and the address is where the code goes.

### The mint and the mail

For a payment that is `pending` or `mail_failed`:

1. `beginAttempt` increments `mail_attempts` and returns the number, only while the outcome is still retryable. (`null` means someone finished it: answer `200`.)
2. `generateDonationCode()` makes a fresh code, `DonationCodeRepository.issue(hash, amount, now)` stores its hash at the row's own amount.
3. `sendMail` sends the `donation-code` template to the **row's** address under log scope `kofi` and the key `donation-code:<id>` (attempt 1) or `donation-code:<id>:<n>`.
4. A `sent` result settles `code_sent` and answers `200`. Anything else settles `mail_failed` and answers `500`, so Ko-fi retries.

**A retry mints a fresh code**, because the plaintext of the first was never kept: the undelivered hash is an inert row nobody holds. Once `code_sent`, a later delivery answers `200` and mints nothing. The mail's recipient, amount and currency are the stored row's, never a later delivery's, so a retry with a different address in the body changes nothing.

Known limits, written down rather than designed away:

- **A mail that timed out but was delivered** leaves two live codes with one held by the donor. The cost is bounded by the donation's own value.
- **Two deliveries of one payment in flight at once** can both read a retryable row and both mint (the attempt counter gives them different keys, so both send). Ko-fi retries serially after a non-`200`, so this needs a duplicate delivery inside one request's time; the cost is the same bounded one.
- **A `code_sent` write that fails after the mail went** logs, still answers `200` (a non-`200` would send a second code) and leaves the row `pending`, so a later duplicate would mint again. The same bound applies.

## Operating it

- **The table is applied to production by hand before the Worker deploys**, and `KOFI_WEBHOOK_TOKEN` must be set (`wrangler secret put KOFI_WEBHOOK_TOKEN`, from the token on Ko-fi's webhook settings) before `secrets.required` lets the deploy through. The webhook URL registered on Ko-fi is `https://<the Worker's host>/kofi/webhook`.
- **A `no_email` payment** is the operator's to settle: the transaction id on the row is the reference, and `scripts/donation-code.ts` issues a code by hand.
- **The table holds a supporter's email and display name**, which the privacy policy does not describe. The policy text is the owner's change; `apps/landing/tests/legal.test.tsx` lists the table so it cannot be forgotten.

## Tests

`tests/kofi-webhook.test.ts` (workerd; the only upstream is a Mailjet stub, and any other host throws): the secret missing or empty is refused with nothing written; a wrong, absent or partial token is `401` with no row; a malformed body is `400`; an oversize body is `413`, including an understated `Content-Length`; a valid donation is one `kofi_donations` row (`code_sent`), one `donation_codes` row, one `email_log` row (`kofi` / `donation-code` / `donation-code:<id>`) and one Mailjet call whose code redeems through `POST /connect/donate/redeem` into one thirty-day boost; a replay is `200` with nothing new; a Mailjet failure is `500`, the retry sends under `:2`, and the next delivery sends nothing; every ignored case and every no-address case is `200` with the matching outcome and no code. The `donation-code` template's own tests are in the same file. `packages/core/tests/kofi-donations.test.ts` holds the repository: one owner per delivery, the transitions and the attempt counter.
