# Ko-fi donations

Issues #278, #288 and #310. `POST /kofi/webhook` (`handleKofiWebhook` in `src/kofi.ts`) records a Ko-fi payment. The donor claims it two ways: by email through `POST /connect/donate/claim` (`handleDonateClaim` in `src/connect.ts`), or with the code `POST /kofi/code` (`handleKofiCode` in `src/kofi.ts`) derives for that payment from its transaction id and returns to the n8n workflow, which emails it. The code is spent through `POST /connect/donate/redeem` (`handleDonateRedeem` in `src/connect.ts`), the same route an operator-issued code uses. The Worker mints no random code and sends no mail on the Ko-fi path; the n8n workflow does the emailing. The Worker also owns the claim email's durable delivery state (`kofi_donations.email_status`, migration `0026`), claimed before Gmail is called and settled after, so the n8n workflow stays stateless across executions and a Ko-fi replay can recover an unsent email (#310).

The first design (#278, #288) had the Worker mint a random redeem code per payment and mail it from Mailjet; #288 removed that because Ko-fi cannot deliver a per-donor secret and Mailjet's free plan caps sends. That #288 version left the donor only email-claim. This version restores a code, but derives it statelessly in the Worker with an HMAC secret and has the n8n workflow fetch and email it, so no plaintext is stored and no Mailjet send is spent on it. The tables are `packages/core/docs/01-schema-and-migrations.md` "0022", "0023", "0024", "0025" and "0026".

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

Every delivery that passes the token leaves one `kofi_donations` row, keyed on `kofi_transaction_id`. The first delivery inserts it with `INSERT ... ON CONFLICT DO NOTHING RETURNING`; an empty answer means an earlier delivery owns the payment. The row is then read; a row that somehow vanished answers `500 { error: 'internal' }`. Every recorded delivery answers `200 { received: true, outcome, created }`: `outcome` is the stored row's outcome (the first delivery's decision) and `created` is true only for the delivery that inserted the row, false on a replay. A downstream consumer — the dedicated n8n stack's `kofi-010-donation-email` workflow — emails the donor only when `outcome: 'pending'` (first delivery or replay), asking the Worker's email state endpoints whether the send is still unsent; the classification rules stay here and are never repeated there. A database failure answers `500 { error: 'internal' }` so Ko-fi retries.

| `outcome`          | Meaning                                                                                                       | Answer | Claimable |
| ------------------ | ------------------------------------------------------------------------------------------------------------- | ------ | --------- |
| `ignored:type`     | Not a `Donation`                                                                                              | `200`  | no        |
| `ignored:currency` | Not `USD`                                                                                                     | `200`  | no        |
| `ignored:amount`   | Not a plain decimal inside the donation range                                                                 | `200`  | no        |
| `no_email`         | A qualifying donation with no usable address Ko-fi shared; the operator settles it by hand                    | `200`  | no        |
| `pending`          | A qualifying donation with a usable address, awaiting a claim by that address or a redeem of its derived code | `200`  | yes       |

`code_sent` and `mail_failed` remain in the `outcome` CHECK from `0023` so already-written rows stay valid, but nothing writes them any more, and `mail_attempts` stays at its default. The derived code's existence is recorded in `donation_codes.kofi_transaction_id` from `0025`, not in an outcome.

An ignored payment stores **no email and no name**. A `no_email` row keeps the display name and amount so the operator can find the payment.

## The code route and deriving the code

`POST /kofi/code` (`handleKofiCode` in `src/kofi.ts`) sits beside `/kofi/webhook` in `src/index.ts`, before and outside the bearer, tenancy and Origin branches: it is server-to-server and takes no session. It is the only place a Ko-fi code is minted.

- **Auth.** `KOFI_CODE_TOKEN` is read first; missing or empty answers `503 { error: 'not_configured' }` before the body. A request without a matching `Authorization: Bearer <token>` is `401 { error: 'unauthorized' }` with no database access; the compare is constant-time on both SHA-256 digests, like the webhook token, and the token is never read from a query string. Only `POST`; anything else is `405` with `Allow: POST`.
- **Body.** The same `MAX_EVENT_BYTES` cap as the webhook (`413 { error: 'body_too_large' }`), then a JSON object with a non-empty string `kofi_transaction_id` at most 100 characters is required; anything else is `400 { error: 'malformed_body' }` with no write.
- **What it answers for.** Only a stored `kofi_donations` row whose `outcome = 'pending'` and `claimed_at IS NULL`, and whose amount is acceptable, is claimable by code. Unknown transaction id, non-pending outcome and already-claimed row all answer the same `404 { error: 'not_claimable' }` — no oracle between the three. A database failure answers `500 { error: 'internal' }` so the fetch can be retried.
- **The derivation.** `deriveKofiDonationCode(KOFI_CODE_KEY, kofi_transaction_id)` in `packages/core/src/donation-codes.ts` computes `HMAC-SHA-256(key, 'kofi-code:v1:' || kofi_transaction_id)`, encodes its first 16 bytes in the existing 26-character Crockford code and formats it in groups of four (`formatDonationCode`), then hashes the canonical 26 characters with SHA-256 (lowercase hex) as `donation_codes.code_hash`. Same transaction → same code on every call, different transaction → different code; without `KOFI_CODE_KEY` the code is unguessable, and the key is never stored or logged.
- **What is stored.** One `donation_codes` row linked by `kofi_transaction_id` (migration `0025`, partial unique index), inserted with an `INSERT ... SELECT` from the `kofi_donations` row so amount and link come from the database, `ON CONFLICT DO NOTHING`. Repeating the call returns the same code and never a second row; a concurrent double fetch creates one row. Only the hash is stored: the plaintext code is never in D1, never in a log, never in the Ko-fi webhook response and never in the audit. If a stored row's hash does not equal the freshly derived hash (a rotated `KOFI_CODE_KEY`), the route logs that mismatch without the code and answers `500 { error: 'internal' }` rather than handing out a dead code.
- **The answer.** `200 { "code": "XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX" }` — the formatted code only. The n8n workflow puts it in the email and never stores it in the Worker's tables.

## The claim email's durable state

The n8n workflow keeps no state between executions (issue #310). The Worker owns the claim email's
delivery state on the payment row (`kofi_donations.email_status`, `email_attempts`,
`email_claimed_at`, `email_sent_at`, `email_updated_at`; migration `0026`), keyed by
`kofi_transaction_id`, because it already owns the payment mutex and the derived code. Three internal
routes sit beside `/kofi/code` in `src/index.ts`, outside the bearer, tenancy and Origin branches,
authenticated with the same `KOFI_CODE_TOKEN` bearer (constant-time compare, `503` when unset, `401`
otherwise, `405` non-POST, `400` malformed body, `413` oversize):

- **`POST /kofi/email/claim`** — body `{ kofi_transaction_id }`. One atomic `UPDATE` claims the send:
  it matches only a `pending`, unclaimed payment whose `email_status` is `none` or `failed`, or whose
  `sending` claim is older than `KOFI_EMAIL_CLAIM_LEASE_MS` (ten minutes), increments
  `email_attempts` and returns it. A granted claim answers `200 { send: true, attempt }`. When no row
  matches, the route reads the row and answers `200 { send: false, state }`: `sent` (already mailed),
  `in_progress` (another execution holds a live claim) or `not_claimable` (unknown, non-pending or
  already claimed by the donor). Two concurrent Ko-fi retries therefore cannot both be granted a
  send, and a crashed execution's claim expires after the lease so a retry can recover the email.
- **`POST /kofi/email/sent`** — body `{ kofi_transaction_id, attempt }`. Marks the claim `sent` with
  `email_sent_at` only while `email_status = 'sending'` and `email_attempts = attempt`, so a stale
  execution cannot settle a newer claim. Answers `200 { marked: boolean }`.
- **`POST /kofi/email/failed`** — body `{ kofi_transaction_id, attempt }`. Marks the claim `failed`
  under the same attempt guard, so the next Ko-fi retry can claim the unsent email again. Answers
  `200 { marked: boolean }`.

A database failure on any of the three is `500 { error: 'internal' }`. The state columns hold only
the status, attempt count and timestamps — never the donor's address, the redeem code or a token.
**The delivery guarantee is at-least-once with a bounded duplicate window, never exact-once:** Gmail
has no idempotency key, so if Gmail accepts the message and the execution dies (or times out) before
`/kofi/email/sent` marks it sent, the state stays `sending` and after the lease a Ko-fi retry may
send again. The workflow answers Ko-fi `500` on a Gmail failure (`email_failed`) so the retry is
meaningful, and `200` on `sent`/`not_claimable`/`email_already_sent`. `apps/n8n/workflows/kofi-010-donation-email/README.md`
owns the workflow's side and the full guarantee wording.

## Claiming a payment

`POST /connect/donate/claim` (`handleDonateClaim` in `src/connect.ts`) is a Connect route: a browser session is the credential (`AUTH.validateConnectSession`), only `POST`, and `405` with `Allow: POST` otherwise.

The body is a JSON object, `{ "email": "..." }`, or `{}`. Only `email` is read, and the tenant comes from the session through `ensureTenant`, never the body. With no `email` field the target is the account's own Google-verified address (`accounts.email`, the helper at `connect.ts`); with one it must be a string that trims to an `isMailAddress` — otherwise `400 { error: 'Send a JSON object with an "email" field.' }`. A body that is not a JSON object, or has no usable `email`, is the same `400`. A suspended tenant is not refused here, for the same reason as the redeem route: it is the person's own money arriving.

An account with no stored address, or one whose address cannot be read (the helper logs and returns the empty string), therefore takes the empty answer: the claim matches nothing and nothing is logged as the address. The typed field is that account's path.

The route lists the rows with `KofiDonationRepository.claimableForEmail(target)`: case-insensitive on the address, `outcome = 'pending'` and `claimed_at IS NULL` only, oldest first. For each row in order it calls `KofiDonationRepository.claim(row.kofiTransactionId, tenant.id, accountId, now)`, collecting the amount of every claim that succeeded; `boostUntil` is the last successful claim's new boundary, or when none was claimed the tenant's current `boost_until` (re-read, so an empty answer reflects a boost another request just granted). The answer is `200 { claimed: string[], boostUntil: number | null }`: `claimed` holds the money strings bound by this request, usually `[]` or one.

**One batch, and the order that avoids the trap.** Each claim is one `db.batch([boost, audit, claim])`, mirroring `DonationCodeRepository.redeem`. A D1 batch is one transaction but does not stop when a statement matches no row, so the boost and the `donation_received` audit row come **first**, each carrying `EXISTS` / `SELECT` on the payment still being `pending` and `claimed_at IS NULL`, and the claim `UPDATE` comes last and flips `claimed_at` (with `claimed_tenant_id`). Do not reorder it or loosen a guard: a claim-first shape guarded on the new `claimed_at` would also match a second same-millisecond request of the same tenant and extend the boost twice. A second claim of the same payment returns `null` and writes nothing; a concurrent double claim grants exactly one boost and one audit row.

**The second door: spending the code.** The code `POST /kofi/code` derives is spent through `POST /connect/donate/redeem` like any operator code. A code whose `kofi_transaction_id` is set carries a linked payment: `DonationCodeRepository.redeem` runs one `db.batch([boost, audit, spend, claimKofi])`. The boost and `donation_received` audit come first carrying BOTH the unspent-code guard and an `EXISTS` on the linked `kofi_donations` row being `outcome = 'pending' AND claimed_at IS NULL`; the `spend` UPDATE requires `redeemed_at IS NULL` and, for a linked code, the same pending+unclaimed guard, and runs before the final `claimKofi` UPDATE, which marks the payment `claimed_at`/`claimed_tenant_id` ONLY when the code just spent for this tenant (`redeemed_at = now AND redeemed_tenant_id = tenant`) and the payment is still pending+unclaimed. Operator codes (`kofi_transaction_id IS NULL`) match no payment and behave exactly as before. The consequence is one mutex across both doors: redeem first → a later email claim lists nothing and writes no boost or audit; email claim first → redeem answers its existing `422` refusal and writes nothing; a concurrent double redeem → one `200`, one `422`, one boost, one audit; a racing redeem and email claim → exactly one grant. `tests/donate-redeem.test.ts` pins all four cases.

**No oracle.** An unknown address, an address with no pending payment, and an already-claimed payment all answer `200 { claimed: [], boostUntil }`, with the same shape. There is no error that says whether a payment exists.

**The accepted risk.** The route cannot prove that the payer owns the address Ko-fi carried. A signed-in person who types someone else's Ko-fi email can claim their pending payment. That is accepted: the value is the small donation amount, a payment is claimable once, and the answer carries no oracle; the account's own verified address is the default path.

The audit row is `donation_received` with `field = 'donation'`, actor kind `account`, the signed-in account id, `event_id` NULL and the payment's own amount read from its row; no new audit vocabulary.

## Operating it

- **The tables are applied to production by hand before the Worker deploys**: `0023`, `0024`, `0025` and `0026` before the Worker that claims a payment, mints its code or records the claim email's state. Apply `0026` with `bunx wrangler d1 migrations apply zotero-mcp-tenants --remote` from `apps/mcp` (the parent applies it before merge; do not apply it from a feature branch). The three secrets `KOFI_WEBHOOK_TOKEN` (from Ko-fi's webhook settings), `KOFI_CODE_KEY` (32 random bytes hex, the HMAC key) and `KOFI_CODE_TOKEN` (the bearer the n8n workflow presents to `/kofi/code` and `/kofi/email/*`) must be set before `secrets.required` lets the deploy through; the n8n workflow's `KOFI_010_CODE_TOKEN` carries the same value as `KOFI_CODE_TOKEN`. The webhook URL registered on Ko-fi is `https://<the Worker's host>/kofi/webhook`, and the n8n workflow calls `https://<the Worker's host>/kofi/code` and the three `/kofi/email/*` routes.
- **A `no_email` payment** is the operator's to settle: the transaction id on the row is the reference, and `scripts/donation-code.ts` issues a code by hand, which the donor spends through `POST /connect/donate/redeem`.
- **The table holds a supporter's email and display name**, which the privacy policy does not describe. The policy text is the owner's change; `apps/landing/tests/legal.test.tsx` lists the table so it cannot be forgotten.
- **The Worker sends no mail for a Ko-fi payment.** `packages/core/docs/08-mail.md` lists the mail call sites, none of which is Ko-fi. The n8n workflow emails the donor through Gmail: it claims the send through `POST /kofi/email/claim`, fetches the derived code from `POST /kofi/code` and carries it in the claim notice, keeping the email-claim sentence as the fallback; if the code fetch fails after its one retry it still sends the mail without the code paragraph; it settles the send through `POST /kofi/email/sent` or `/kofi/email/failed`. The accepted risk — a failed n8n execution's saved data holds the email and thus a live code for the retention window — is recorded in `apps/n8n/workflows/kofi-010-donation-email/README.md`; execution storage is off, and the Worker's email state columns hold no address, code or token.

## Tests

`tests/kofi-webhook.test.ts` (workerd; any outbound `fetch` throws): the secret missing or empty is refused with nothing written; a wrong, absent or partial token is `401` with no row; a malformed body is `400`; an oversize body is `413`, including an understated `Content-Length`; a valid donation is one `kofi_donations` row (`pending`, with email and name), zero `donation_codes` rows, zero `email_log` rows, no fetch at all, and neither the response nor the rows carry the derived code or its hash; a replay is `200` with nothing new; every ignored case is `200` with the matching outcome and no email or name; every no-address case is `200` `no_email`. `tests/kofi-code.test.ts` owns `POST /kofi/code`: `405` non-POST, `503` unconfigured, `401` absent/wrong token and a query-string token never read, malformed and oversize bodies `400`/`413` with no row, the code deterministic from `KOFI_CODE_KEY` + transaction id in the existing format, one row and only its hash, no plaintext or token in logs, a repeat returning the same code with still one row, a concurrent double fetch creating one row, `404` `not_claimable` for unknown / ignored / no_email / claimed with one shape, and a rotated-key or database failure `500`. `tests/kofi-email.test.ts` owns the claim email state routes: `405`, `503` unconfigured, `401` absent/wrong/query-string token, malformed and oversize bodies, attempt validation, the first claim granted, a replay after `sent` refused, `in_progress` while a live claim is held and reclaim after the lease, concurrent claims producing one sender, a failed send reclaimed and a stale attempt unable to settle a newer claim, `not_claimable` for unknown/ignored/no_email/claimed, database failure `500`, and no address or token in responses or logs. `tests/donate-redeem.test.ts` owns the linked-code door: redeem then claim claims nothing, claim then redeem is `422` with nothing written, concurrent double redeem grants one, a racing redeem and email claim grants exactly one, and operator codes stay unlinked. `tests/donate-claim.test.ts` owns the claim route: `401` without a session, auto-claim by the account email case-insensitively into a thirty-day boost, one audit row and the claimed columns, a second claim answering `claimed: []`, the typed-email fallback, a claimed row not claimable by another account, a concurrent double claim granting one boost, malformed bodies `400`, a suspended tenant allowed, ignored/no_email rows never claimed, and no `email_log` row. `packages/core/tests/kofi-donations.test.ts` holds the repository claim batch and the email claim/settlement state; `packages/core/tests/donation-codes.test.ts` holds the code derivation, `issueKofi`, the redeem batch with a linked and an operator code, and a racing claim; `apps/mcp/tests/kofi-webhook.test.ts` and `apps/mcp/AGENTS.md` state the invariants.
