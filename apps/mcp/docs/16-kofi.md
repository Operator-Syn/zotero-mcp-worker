# Ko-fi donations

Issues #278 and #288. `POST /kofi/webhook` (`handleKofiWebhook` in `src/kofi.ts`) records a Ko-fi payment, and the signed-in account claims it by email through `POST /connect/donate/claim` (`handleDonateClaim` in `src/connect.ts`). No code is minted and no mail is sent on the Ko-fi path.

The first design (#278) minted a redeem code per payment (`packages/core/src/donation-codes.ts`, #154) and mailed it to the donor through Mailjet. That was removed in #288 because Ko-fi cannot deliver a per-donor secret — it posts outward only, has no API to message a supporter, and its receipts share one static template — so our own email was the only way a donor received the boost, and Mailjet's free plan caps sends. The table is `packages/core/docs/01-schema-and-migrations.md` "0023" and "0024".

## What Ko-fi sends

`POST`, `application/x-www-form-urlencoded`, with **one field, `data`, whose value is a JSON string** (checked against Ko-fi's help article "Does Ko-fi have an API or webhook?" and its community field list on 2026-12-24). The fields the route reads: `verification_token`, `kofi_transaction_id`, `message_id`, `type` (`Donation`, `Subscription`, `Commission` or `Shop Order`), `amount` (a string such as `"3.00"`), `currency`, `from_name` and `email`. **`email` is present only when the supporter chose to share it**, so it may be absent or `null`.

Three facts shape the design:

- **There is no reference field**, so a Ko-fi payment cannot name a tenant. The row is recorded without one; the claim binds it to the signed-in account's tenant when an address matches.
- **There is no signature.** `verification_token` is a static shared secret inside the body. Whoever learns it can forge a donation, which is why it is a Worker secret, never logged, and compared in constant time.
- **Ko-fi retries until it is answered `200`, with the same `kofi_transaction_id`.** It fires on payments only: there is no refund and no membership-ended event, so there is nothing here that takes a boost back.

## The webhook route

It sits beside `/paypal/webhook` in `src/index.ts`, before the bearer, tenancy and Origin branches: it is server-to-server, so it has no bearer, no session and no `Origin`. It names no tenant and **calls neither PayPal nor Zotero nor Mailjet**; there is no outbound fetch at all. Only `POST`; anything else is `405` with `Allow: POST`.

In order, and each step ends the request when it fails:

1. **The secret.** `KOFI_WEBHOOK_TOKEN` is read first. Missing or empty answers `503 { error: 'not_configured' }` and touches nothing: an unset secret must never turn an absent token into a match. The secret is in `secrets.required`, so a deployment without it refuses to deploy; the runtime check is for the empty string a type cannot see.
2. **The body cap.** `MAX_EVENT_BYTES` (64 KiB, `src/donations.ts`, #207) is applied as the body arrives: `Content-Length` is read first, and the reader counts the bytes it actually receives, so a missing or understated header cannot stream past the cap. Over it is `413 { error: 'body_too_large' }` with nothing read further and no database access. (The reader is a copy of the PayPal route's, because that one is not exported; the constant is shared.)
3. **The shape.** `URLSearchParams` takes `data`, `JSON.parse` reads it, and it must be an object. Anything else is `400 { error: 'malformed_body' }`, no write.
4. **The token.** `401 { error: 'unauthorized' }` when `verification_token` is not a string equal to the secret. **The comparison hashes both with SHA-256 and folds the 32 bytes together with no early exit**, so the time does not depend on how much of a guess was right and the length of the real token is not leaked (hashing equalises the lengths first). There is no database write before this passes.
5. **The ids.** A delivery with no usable `kofi_transaction_id` or `message_id` (a non-empty string, at most 100 characters) is `400`: the payment cannot be deduplicated, so nothing may be recorded for it.
6. **The record**, below.

## What grants

Only a payment that is all of these:

- `type === 'Donation'`. A membership, a commission and a shop order are not donations.
- `currency === DONATION_CURRENCY` (`USD`), exactly.
- An `amount` that `donationAmountAccepted` passes: a plain decimal at or above `DONATION_MIN_AMOUNT` and at or below `DONATION_MAX_AMOUNT`, compared as integers. **A payment over the ceiling is ignored the same as one under the floor**, because a payment's value is the same constant for every amount and a donation that large is a conversation for the operator, not a Worker.

Anything else is recorded and answers `200`; Ko-fi must not retry it.

A qualifying payment is recorded `pending` when it carries a usable `email` (`isMailAddress`) — the only claimable outcome — and `no_email` when it does not. An email is no longer required to record the payment, but it is required to claim it without the operator.

## The outcomes

Every delivery that passes the token leaves one `kofi_donations` row, keyed on `kofi_transaction_id`. The first delivery inserts it with `INSERT ... ON CONFLICT DO NOTHING RETURNING`; an empty answer means an earlier delivery owns the payment. The row is then read; a row that somehow vanished answers `500 { error: 'internal' }`. Every recorded delivery answers `200 { received: true, outcome, created }`: `outcome` is the stored row's outcome (the first delivery's decision) and `created` is true only for the delivery that inserted the row, false on a replay. A downstream consumer — the dedicated n8n stack's `kofi-010-donation-email` workflow — emails the donor only on `created` with `outcome: 'pending'`, so the classification rules stay here and are never repeated there. A database failure answers `500 { error: 'internal' }` so Ko-fi retries.

| `outcome`          | Meaning                                                                                    | Answer | Claimable |
| ------------------ | ------------------------------------------------------------------------------------------ | ------ | --------- |
| `ignored:type`     | Not a `Donation`                                                                           | `200`  | no        |
| `ignored:currency` | Not `USD`                                                                                  | `200`  | no        |
| `ignored:amount`   | Not a plain decimal inside the donation range                                              | `200`  | no        |
| `no_email`         | A qualifying donation with no usable address Ko-fi shared; the operator settles it by hand | `200`  | no        |
| `pending`          | A qualifying donation with a usable address, awaiting a claim by that address              | `200`  | yes       |

`code_sent` and `mail_failed` remain in the `outcome` CHECK from `0023` so already-written rows stay valid, but nothing writes them any more, and `mail_attempts` stays at its default.

An ignored payment stores **no email and no name**. A `no_email` row keeps the display name and amount so the operator can find the payment.

## Claiming a payment

`POST /connect/donate/claim` (`handleDonateClaim` in `src/connect.ts`) is a Connect route: a browser session is the credential (`AUTH.validateConnectSession`), only `POST`, and `405` with `Allow: POST` otherwise.

The body is a JSON object, `{ "email": "..." }`, or `{}`. Only `email` is read, and the tenant comes from the session through `ensureTenant`, never the body. With no `email` field the target is the account's own Google-verified address (`accounts.email`, the helper at `connect.ts`); with one it must be a string that trims to an `isMailAddress` — otherwise `400 { error: 'Send a JSON object with an "email" field.' }`. A body that is not a JSON object, or has no usable `email`, is the same `400`. A suspended tenant is not refused here, for the same reason as the redeem route: it is the person's own money arriving.

An account with no stored address, or one whose address cannot be read (the helper logs and returns the empty string), therefore takes the empty answer: the claim matches nothing and nothing is logged as the address. The typed field is that account's path.

The route lists the rows with `KofiDonationRepository.claimableForEmail(target)`: case-insensitive on the address, `outcome = 'pending'` and `claimed_at IS NULL` only, oldest first. For each row in order it calls `KofiDonationRepository.claim(row.kofiTransactionId, tenant.id, accountId, now)`, collecting the amount of every claim that succeeded; `boostUntil` is the last successful claim's new boundary, or when none was claimed the tenant's current `boost_until` (re-read, so an empty answer reflects a boost another request just granted). The answer is `200 { claimed: string[], boostUntil: number | null }`: `claimed` holds the money strings bound by this request, usually `[]` or one.

**One batch, and the order that avoids the trap.** Each claim is one `db.batch([boost, audit, claim])`, mirroring `DonationCodeRepository.redeem`. A D1 batch is one transaction but does not stop when a statement matches no row, so the boost and the `donation_received` audit row come **first**, each carrying `EXISTS` / `SELECT` on the payment still being `pending` and `claimed_at IS NULL`, and the claim `UPDATE` comes last and flips `claimed_at` (with `claimed_tenant_id`). Do not reorder it or loosen a guard: a claim-first shape guarded on the new `claimed_at` would also match a second same-millisecond request of the same tenant and extend the boost twice. A second claim of the same payment returns `null` and writes nothing; a concurrent double claim grants exactly one boost and one audit row.

**No oracle.** An unknown address, an address with no pending payment, and an already-claimed payment all answer `200 { claimed: [], boostUntil }`, with the same shape. There is no error that says whether a payment exists.

**The accepted risk.** The route cannot prove that the payer owns the address Ko-fi carried. A signed-in person who types someone else's Ko-fi email can claim their pending payment. That is accepted: the value is the small donation amount, a payment is claimable once, and the answer carries no oracle; the account's own verified address is the default path.

The audit row is `donation_received` with `field = 'donation'`, actor kind `account`, the signed-in account id, `event_id` NULL and the payment's own amount read from its row; no new audit vocabulary.

## Operating it

- **The tables are applied to production by hand before the Worker deploys**: `0024` (and already `0023`) before the Worker that claims a payment, and `KOFI_WEBHOOK_TOKEN` must be set (`wrangler secret put KOFI_WEBHOOK_TOKEN`, from the token on Ko-fi's webhook settings) before `secrets.required` lets the deploy through. The webhook URL registered on Ko-fi is `https://<the Worker's host>/kofi/webhook`.
- **A `no_email` payment** is the operator's to settle: the transaction id on the row is the reference, and `scripts/donation-code.ts` issues a code by hand, which the donor spends through `POST /connect/donate/redeem`.
- **The table holds a supporter's email and display name**, which the privacy policy does not describe. The policy text is the owner's change; `apps/landing/tests/legal.test.tsx` lists the table so it cannot be forgotten.
- **No mail is sent for a Ko-fi payment.** `packages/core/docs/08-mail.md` lists the mail call sites, none of which is Ko-fi.

## Tests

`tests/kofi-webhook.test.ts` (workerd; any outbound `fetch` throws): the secret missing or empty is refused with nothing written; a wrong, absent or partial token is `401` with no row; a malformed body is `400`; an oversize body is `413`, including an understated `Content-Length`; a valid donation is one `kofi_donations` row (`pending`, with email and name), zero `donation_codes` rows, zero `email_log` rows and no fetch at all; a replay is `200` with nothing new; every ignored case is `200` with the matching outcome and no email or name; every no-address case is `200` `no_email`. `tests/donate-claim.test.ts` owns the claim route: `401` without a session, auto-claim by the account email case-insensitively into a thirty-day boost, one audit row and the claimed columns, a second claim answering `claimed: []`, the typed-email fallback, a claimed row not claimable by another account, a concurrent double claim granting one boost, malformed bodies `400`, a suspended tenant allowed, ignored/no_email rows never claimed, and no `email_log` row. `packages/core/tests/kofi-donations.test.ts` holds the repository: one owner per delivery, the claimable lookup and the claim batch, including a racing claim.
