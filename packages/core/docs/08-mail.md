# Sending mail

Issue #134. `packages/core/src/mail.ts` is the only code in this repository that sends email; its call
sites live in the MCP Worker's connect routes, its PayPal webhook and notice paths, and the authorization
server's sign-in callbacks, all described below. The table it writes is documented in
`packages/core/docs/07-email-log.md`.

**The mailer lives in `@zmcp/core`, not in a Worker (issue #249).** It started in `apps/mcp`, but the
welcome has to be sent where an account is first written, which is `apps/auth`, and a second sender would
be a second place the rules below can be skipped. It moved beside `email-log.ts`, which owns the claim, and
`grep -rn "api.mailjet.com" --include=*.ts .` finds one file. It fits the package's own rule: it reads no
`env` and no clock of its own. Both Workers hand it their `DB` and their two Mailjet secrets as arguments,
and the provider's address (`MAILJET_SEND_URL`) is exported from `mail.ts` for the tests and the operator
script to import, never retyped.

## Consent comes first

**The class decides the gate, and issue #136 records the decision.** `packages/core/docs/09-email-classes.md`
owns the classes and the rules. `welcome`, `key-added`, `key-removed`, `token-created`, `token-revoked`,
`receipt`, `allowance-spent`, `boost-ending`, `policy-updated` and `farewell` are `service`: they answer the customer's own
action or a fact about their own account, so they need no consent record and carry no footer or removal link.
A template that is not `service` is `marketing` (non-transactional): the mailer reads the per-address decision
after claiming the log row, refuses with the named `consent` failure when the record is missing or withdrawn,
logs the failed attempt, and never calls the provider. A granted marketing message gets the mailer's footer
and a removal link built from the token the mailer mints; only the token's SHA-256 is stored. A
transactional message still arrives after someone leaves the list.

## The rules

- **One entry point.** `sendMail(db, env, { tenantId, to, template, vars, idempotencyKey })`, where `env`
  is anything carrying `MAILJET_API_KEY` and `MAILJET_SECRET_KEY` (`MailEnv`): a Worker passes its own.
  No route, webhook or script calls the provider, builds a mail body or reads the Mailjet secrets itself.
  `scripts/notify-policy-change.ts`, which cannot go through `sendMail` (it writes the claim by hand over
  `wrangler d1`), imports `MAILJET_SEND_URL` and `MAIL_FROM` from the module instead of keeping copies. A second
  way to send is a second place the rules below can be skipped.
- **One attempt, never a retry loop.** The provider is called once. A failure is logged and returned,
  and the key stays spent, so the same call afterwards answers `duplicate` and sends nothing. A second
  attempt is how a duplicate arrives, and a customer cannot un-receive an email. Sending again after a
  genuine failure is a deliberate act with a new key, decided by a person.
- **A mail failure is never the caller's error.** `sendMail` resolves to a result in every case and
  never throws or rejects: a missing secret, an unknown template, a bad address, a missing or withdrawn
  consent record, a provider refusal, a 5xx, a timeout and a dead network are each
  `{status: 'failed', reason, error}` plus a `console.error`. A sign-in, a webhook or a tool call must not
  become a 500 because mail was down.
- **The recipient is never taken from a request body.** The caller reads the address from
  `accounts.email` or a table, for a tenant it has already resolved; a caller that cannot name a tenant
  cannot send. The mailer refuses anything that is not a syntactically valid address before any fetch.
- **Copy lives one file per message.** `packages/core/src/mail-templates/<name>.ts` holds the subject, the text and
  the HTML, built from typed vars. No call site contains a sentence of a message. Vars are checked
  against the template's declared keys: an undeclared or missing one is a programming error and comes
  back as a failed result before anything is claimed, so a test run shows it. A number that is a policy
  (`RETENTION_DAYS`, in `packages/mcp-core/src/retention.ts`) is imported, and the endpoint is a var the caller
  passes in (`env.MCP_RESOURCE` in the MCP Worker, `MCP_RESOURCE` from `apps/auth/src/resource.ts` in the
  authorization server); neither is typed into the copy.
- **A log row is never a copy of the mail.** See the schema page.

## The two secrets and the sender

- `MAILJET_API_KEY` and `MAILJET_SECRET_KEY` are Worker secrets, set with `wrangler secret put`, and
  **secrets are per Worker**: both `zotero-mcp` and `zotero-mcp-auth` hold their own copy of the pair
  (`wrangler secret put <NAME> --name zotero-mcp-auth`, from `apps/auth`). They are required on both: in
  each app's `env.d.ts` and in its `secrets.required`, so a deployment without them refuses to deploy
  instead of quietly sending nothing (#135 for the MCP Worker, #249 for the authorization server). `sendMail` still
  answers a failed result with reason `config`, calls nothing and spends no key when a value is missing
  or empty at runtime, because a type cannot see an empty string.
- The Basic header is `base64(key:secret)`, built in code and sent only as the `Authorization` header.
  It never appears in a URL, a log line, a result or a log row.
- `MAIL_FROM` is `notices@eisora.syn-forge.com`, named "Eisora". It must match an Active sender on the
  Mailjet account, whose sender domain `eisora.syn-forge.com` is validated (SPF and DKIM; DMARC is
  published at `p=none`). The sender is a validation fact held by the provider, not a request
  parameter, so it is a constant and no caller chooses it. Never send as another address, and never
  as a person's own mailbox.

## A 200 does not mean sent

Mailjet answers `200` with `{"Messages":[{"Status": "success" | "error", "To": [{"MessageID", ...}],
"Errors": [...]}]}`. The result is **`Messages[0].Status === 'success'`**, and the provider's id is
`Messages[0].To[0].MessageID`. Anything else, including a `200` whose status is `error`, is a failure
carrying the provider's error identifiers. `response.ok` is never the result, and
`packages/core/tests/mail.test.ts` has a test whose only job is the `200` with `Status: "error"`.

`MessageID` is a 64-bit integer, and JSON parsing rounds anything past 2^53, so the id is read from
the response text; `MessageUUID` is the fallback. Both `TextPart` and `HTMLPart` are sent, because
Mailjet does not make a text part from HTML.

Failures are classified once, in the row's `error` and the result's `reason`: `refused` means the
provider answered and rejected the message or the address (a 4xx, or a `200` with `Status: "error"`, with
`recipient refused` when the error names the `To` field), and `unavailable` means the provider could not
be reached or did not finish (a 5xx or 429, a network failure, a timeout, an answer that cannot be
read). No code Mailjet does not send is invented. The deadline is `REQUEST_TIMEOUT_MS`, an
`AbortSignal.timeout`, as in `apps/mcp/src/paypal.ts`.

## Message classes

Each template declares a class, and `MailClass` is `service | marketing`. `service` is transactional: a
message the recipient's own action caused (connecting a key, making a token, paying a donation), or a fact
about their own account (allowance spent, boost ending, policy change); it carries no footer and no removal
link. `marketing` is non-transactional: it needs a granted per-address consent record, gets the footer and
removal link appended by the mailer, and is refused when the record is missing or withdrawn. No template is
registered as `marketing` today; adding one cannot skip the class's rules. Giving a template the `service`
label never makes an announcement or reminder transactional. `09-email-classes.md` owns the copy rules, the
security-subject rule and the quiet-hours rule.

## The call sites

The connect routes in `apps/mcp/src/connect.ts` each answer something the customer just did; the PayPal webhook, the account-deletion farewell and the sign-in welcome are described in their own sections below.

| Route                                                      | Template        | `idempotencyKey`                    | Vars                             |
| ---------------------------------------------------------- | --------------- | ----------------------------------- | -------------------------------- |
| `POST /connect/key` (`handleKey`)                          | `key-added`     | `` `key-added:${auditId}` ``        | `{ endpoint: env.MCP_RESOURCE }` |
| `POST /connect/disconnect` (`handleDisconnect`)            | `key-removed`   | `` `key-removed:${auditId}` ``      | none                             |
| `POST /connect/tokens/create` (`handleTokenCreate`)        | `token-created` | `` `token-created:${created.id}` `` | `{ label: created.label }`       |
| `POST /connect/tokens/revoke` (`handleTokenRevoke`)        | `token-revoked` | `` `token-revoked:${id}` ``         | none                             |
| `POST /connect/account/deletion` (`handleAccountDeletion`) | `farewell`      | `` `farewell:${requestedAt}` ``     | `{ deletedOn }`                  |

- **When, and the ordering.** `key-added` is sent after the key passed every check, `replaceCredential`
  stored it, the `connect` or `credential_rotated` audit row was written and `admitIfNeeded` ran. Every
  refusal returns earlier, so a key Zotero rejects, a key with no personal-library access and a failed
  credential write send nothing and claim nothing. `key-removed` is sent after the stored file copies,
  the tokens, the file links and the credential are deleted and the `disconnect` audit row is written.
  `apps/mcp/tests/connect.test.ts` has a case for each.
- **Only a real removal is mailed.** The route records a `disconnect` for a repeat too. `key-removed` is
  sent only if a credential row existed before the delete (revoked or not), so a repeat sends nothing:
  "your key was removed" would be false.
- **Access tokens (issue #248).** `token-created` is sent after `createAccessToken` stored the row, so the
  limit refusal (`422`), a missing key and a bad label send nothing. `token-revoked` is sent after
  `revokeAccessToken` deleted the caller's own row; a `404` (someone else's token, or a repeat of a revoke)
  returns before it and sends nothing, so the mail follows the customer's own action and never a probe.
  The key is the public `tenant_tokens.id`, not an audit row: tokens write none, and the id is stable across
  a retry of a revoke (the row is gone, the id is not) and never reused by a later token. A retried create
  makes a second token with a second id, which is honestly a second event and a second mail.
- **The label is the one customer-supplied value in any message.** It is read from the stored row, never the
  request body, and passed to `compose`, which escapes every paragraph with `escapeHtml` for the HTML part
  while the text part keeps the customer's own characters; a template must not escape it again (that
  double-escapes the HTML and corrupts the text). `token-created` shows at most 40 code points of it, then an
  ellipsis, so a label at the route's 60-character limit cannot make a wall of text, and it never puts the
  label in the subject. `apps/mcp/tests/connect.test.ts` case `f` pins the escaping and `g` the bound.
- **No part of a token in any message.** The token value, its hash and any prefix of either are never a var,
  never in the copy and never in `email_log`: `token-created` declares the label alone, and case `e` asserts
  it against the actual `zmcp_` string the route answered.
- **Who.** The address is `accounts.email`, read by the account id the session named. The request body is
  never read for it. Disconnect never writes `accounts`, so reading it after the deletes is the same read.
- **Why the key is the audit row's id.** `email_log` is unique on `(tenant, template, key)`, so the key
  decides how many mails a tenant gets. A literal made the welcome once-ever, which is right for a welcome
  and wrong for a change: a second or third change would be silent, and that is when a stranger's would
  be. A hash of the key collides when someone re-adds the same key, an event this exists to report; a
  timestamp or a random id makes a retried request send twice with nothing to show for it. The audit
  row's id (`AuditRepository.record` answers it) gives one mail per **recorded event**, so the mail and
  the history the customer can see agree. A retried request that writes a second audit row is honestly
  two events, two rows and two mails, and `apps/mcp/tests/connect.test.ts` says so (case `c2`).
- **No audit row, no mail.** `audit()` answers `null` if the write failed (the request still stands). There
  is then no event to key on, and falling back to a literal would bring back the silent second change, so
  nothing is sent for it.
- **What the messages never hold.** Any part of the key, its ciphertext, a library id or an item title. The
  button names are the dashboard's own words ("Disconnect Zotero key", "Connect this key", "Make a token"). None of the mails
  has a footer or an unsubscribe link: all are `service`.
- **Awaited inline.** The handler has no `ctx` for `waitUntil`. The call never throws, so awaiting cannot
  fail the request, and awaiting keeps the log row settled before the response. The worst case is the
  mailer's 10 s timeout (`REQUEST_TIMEOUT_MS`) on a slow provider, added to the response once per event.
- **The result is not read.** A failed send was already logged by the mailer and never changes what the
  customer is told. A failed send keeps its key spent (see the rules above).
- **`key-added` is not a welcome.** #135 sent a welcome-shaped message on the first key; the welcome moved
  to the sign-in (next section), and `key-added` now reports the one thing its trigger is evidence of: a
  key was connected. It says so, names what a stranger could do about it, and keeps the endpoint for a
  person who has not yet added it, without recounting what the assistant can do or counting steps left.

## The welcome

Issue #249. The first sign-in of an account sends `welcome`, before any Zotero key or tenant exists, from
the two places an account is first written: the OAuth callback (`/auth/google/callback`, in
`apps/auth/src/index.ts`) and the Connect callback (`/connect/callback`, in `apps/auth/src/connect.ts`),
both through `sendWelcome` in `apps/auth/src/welcome.ts`. #135 sent its welcome on the first key instead,
so a person who signed in and stopped had heard nothing, and one on their third key was told the product
once, too late to help.

- **The claim: `('account:<id>', 'welcome', 'welcome:<id>')`.** `email_log.tenant_id` is `NOT NULL TEXT`
  with no foreign key (`0021_email_log.sql`), and there is no tenant at sign-in, so the account stands in
  for it under its own prefix: an account id and a tenant id are different id spaces, and the prefix keeps
  a welcome from ever sharing a unique-index slot with a tenant's mail. No migration was needed and none
  was written. The key is `welcome:<account id>`; `<account id>` is `accounts.id`, stable across sign-ins
  because the account key is `(auth_issuer, auth_subject)`.
- **Once ever, without detecting an insert.** The account upsert is `ON CONFLICT DO UPDATE` and cannot say
  whether it inserted (the trap #165 hit with invoices). It does not need to: every sign-in calls
  `sendWelcome`, the first owns the claim, and the rest answer `duplicate` with no provider call. It also
  means an account that existed before #249 gets its welcome at its next sign-in, once.
- **A failed welcome is not retried.** As everywhere: the key stays spent, so a Mailjet outage on a
  person's first sign-in costs them the welcome rather than risking two. The sign-in never fails because
  of it: `sendMail` resolves to a result in every case, `sendWelcome` catches the one thing that is not its
  to promise, and the result is not read.
- **Awaited inline.** The Connect handler holds no `ctx` for `waitUntil`, and awaiting keeps the log row
  settled before the redirect. The worst case is the mailer's 10 s deadline added to one sign-in during a
  provider outage.
- **Who.** `accounts.email` as the upsert returned it, falling back to the Google email the same callback
  just verified; never a request value. An address the mailer refuses sends nothing.
- **Copy.** One sentence on what the assistant will be able to do, then the three steps in the order a
  person does them: connect a Zotero key, copy the endpoint, add it to the assistant. The endpoint is
  `MCP_RESOURCE` (`apps/auth/src/resource.ts`, the constant the OAuth provider's `resources` list reads) and
  the retention sentence is worded from `RETENTION_DAYS`. `packages/core/tests/welcome.test.ts` asserts both
  against the constants; `apps/auth/tests/connect.test.ts` and `oauth.test.ts` assert one message for
  repeat sign-ins and one for an account with no key.
- **`service`.** Signing in is the person's own action: no unsubscribe link, no reply invitation, not held
  by the consent decision.

## The receipt for a donation

Issue #137. The PayPal webhook is `POST /paypal/webhook` (`handleDonationWebhook` in `apps/mcp/src/donations.ts`), template `receipt`. PayPal invoices the donor and sends its own receipt; this one says what PayPal's cannot, which is what the donation bought here.

- **When.** Only for a delivery that won the event claim and granted: a verified, fully paid `INVOICING.INVOICE.PAID` whose `claimAndGrant` batch committed (the claim, invoice move, boost and `granted` outcome all succeed together). It is sent after the boost is granted, the `donation_received` audit row is written and the outcome is recorded. A replay finds a finished or in-flight claim and returns before any of that, so it sends nothing and does not extend the boost again; a refused, ignored, partial or reversed delivery sends nothing.
- **Key.** `receipt:<eventId>` (`receiptMailKey`), the donation event id PayPal assigned. The replay is already skipped by the leased event claim (`DonationRepository.claim` / `claimAndGrant`); the key is the second lock, so a replay that did get past it would still be a `duplicate` with no fetch.
- **Who.** `accounts.email` joined through `tenants.account_id`, for the tenant the invoice's reference named and the database confirmed. No address, or one the mailer would refuse, sends nothing and logs nothing, like `notice-mail.ts`.
- **What it says, and where each value comes from.** The amount and the invoice id come from the verified event's invoice (`invoiceAmount`, `invoiceIdOf`), never the request body. The currency is the stored `donation_invoices` row's (`DonationInvoiceRepository.byInvoiceId`, scoped to the tenant); an invoice this service never sent has no row and falls back to `DONATION_CURRENCY`, the one currency `isFullyPaid` already required. The instant the boost ends is read from the tenant after the grant and spelled by `letterInstant`; the limits while it is live are `effectiveLimits(boostUntil, now)` passed in as numbers, so the template reads no clock and types no limit.
- **Nothing live, nothing sent.** If the tenant read after the grant shows no live boost, or the event carries no invoice id or amount, nothing is sent rather than inventing a value.
- **The marked line.** Exactly one paragraph is marked: if the amount or the dates look wrong, write to `RECEIPT_REPLY_ADDRESS` and we will look at it. The address is a copy of the first entry of the landing page's `CONTACT_EMAILS`, because this Worker imports nothing from `apps/landing`, and `apps/dashboard/tests/jsdom/receipt-copy.test.ts` reads both files so the copy cannot drift. It is named in the sentence only; there is no reply-to header. There is no unsubscribe line, no footer and no request for another donation.
- **A failed send is never the webhook's.** The helper is awaited inline and never throws; a failure is logged and the response is still `200`, so PayPal does not retry a delivery that already granted. The key stays spent, as everywhere.
- **Tests.** `apps/mcp/tests/receipt.test.ts` covers the template and the webhook: one `email_log` row per grant, none on a replay, the dates and limits checked against `letterInstant` and `effectiveLimits`, no address, and a Mailjet 500 that leaves the `200` and the grant.

## The account-deletion farewell

Issue #334. The account-deletion request is `POST /connect/account/deletion` (`handleAccountDeletion` in
`apps/mcp/src/connect.ts`), template `farewell`. It is a `service` message: the person's own request caused it.

- **When.** Only after `AccountDeletionRepository.request` has recorded the schedule and `revokeConnectedAccess`
  and `deleteTenantTokens` have succeeded, so the letter can truthfully say the account is signed out and agents
  have lost access. A `502` on failed revocation sends nothing; the retry that succeeds sends under the same key.
  `DELETE` (Cancel deletion) and a repeat `POST` send nothing.
- **Key and account prefix.** `email_log` claims `('account:<id>', 'farewell', 'farewell:<requestedAt>')`. The
  account prefix keeps this account-level message out of a tenant's unique-index slot (the welcome uses the same
  convention), and the first request instant makes a repeat POST or concurrent retry a `duplicate` with no fetch
  while a later deletion request after a cancel is a new mail.
- **Who.** `accounts.email`, read by the account id the session named; never a request body. A missing or
  usable-looking address that the mailer refuses is its `recipient` failure and never changes the `200`.
- **Date.** The stored schedule's `scheduledFor` is worded by the caller with `longDate(utcDate(scheduledFor))`
  and passed as `deletedOn`; the template refuses an empty or ISO form and states the grace length from
  `ACCOUNT_DELETION_GRACE_DAYS` (7), never a literal.
- **Copy.** Warm and plain on the same paper sheet as every other message: it records the request, names the
  date once, says what disappears and what stays anonymised, tells the reader how to cancel during the grace
  period, and marks the one line for a request they did not make. No key, token, library or email variable
  appears; the only var is the day. `packages/core/tests/mail.test.ts` and
  `apps/mcp/tests/account-deletion.test.ts` own the template and call site; `packages/core/docs/09-email-classes.md`
  owns the class rules.

## The notices that are also mailed

Issue #138. Two of the in-product notices (`packages/core/docs/06-notices.md`) also go by email. **Email
carries only a wall or a deadline; the in-product notice keeps everything else.**

| Threshold                                            | In the tool result | By email |
| ---------------------------------------------------- | ------------------ | -------- |
| Allowance 50 / 75 / 90%                              | yes                | no       |
| Allowance spent (`USAGE_NOTICE_SPENT`)               | yes                | **yes**  |
| Boost 7 days / 3 days (`BOOST_NOTICE_WINDOWS`)       | yes                | no       |
| Boost last day (the smallest `BOOST_NOTICE_WINDOWS`) | yes                | **yes**  |

The reasoning is what each message is for. A tool result is read by whoever is watching the assistant,
and 50% is information for that moment. A wall is different: the next call is refused, and a person who
was not watching learns it from a failure. A boost deadline is different too: the limits drop and the
person meets the lower rate as a refusal. Anything softer, mailed, is a newsletter in all but name, and
three mails a day for one allowance would be exactly that. Both mails make no offer and ask for nothing:
the first says when calls resume, the second says the date.

- **A letter spells its dates; a tool result carries the machine's.** The two notices share one instant and render it twice, on purpose: the in-product sentence prints the charge's `resetAt` as the ISO string it is, because that rides a JSON answer, while the mail prints `22 December 2026 at 16:00 UTC`. `notice-mail.ts` holds the instant and does the spelling, so the templates still read no clock, and each template refuses the machine form (`2026-12-26`, `2026-12-22T16:00:00.000Z`) as a var rather than printing it — a date a template has to spell is a date the caller should have spelled. This is the same correction the `token-created` mail needed on 2026-12-21, when it shipped a timestamp in the middle of a sentence.
- **Templates.** `allowance-spent` (var `resetAt`) and `boost-ending` (var `endsOn`). Both are `service`: no
  unsubscribe line, no footer, no invitation to reply, sent whatever any list state says. Neither reads a
  clock, and `boost-ending` states the date once rather than adding a countdown beside it.
- **Keys.** One mail per threshold per cycle, and the `email_log` key reuses the identity `usage_notices`
  already holds, built from the exported constants rather than typed: `notice:usage:100:<day>`
  (`USAGE_NOTICE_SPENT`, `usageDay(now)`) and `notice:boost:86400000:<boostUntil>` (the smallest
  `BOOST_NOTICE_WINDOWS` entry, `String(boostUntil)`). Crossing the same threshold again in the cycle is
  a `duplicate` with no fetch; a new day or a new boost end is a new cycle and mails again.
- **The in-product notice is unconditional.** It is appended first and does not depend on the mail. A
  tenant with no address, an address the mailer refuses, and a send that fails all still get the sentence,
  and the tool result is byte-for-byte what it would have been without the mail.
- **Where it lives.** `apps/mcp/src/notice-mail.ts` (`mailNotice`), called by `appendNotices` in `apps/mcp/src/index.ts`
  with the notice the core function returned (`SpokenNotice`: kind, threshold, cycle, text). The address
  is `accounts.email` joined through `tenants.account_id` for the tenant the gate resolved, never a
  request value. No address sends nothing and logs nothing; a failure is logged by the mailer and
  swallowed.
- **Awaited inline**, like the connect routes: the call cannot throw, and the worst case is the mailer's
  10 s timeout added once, to the one call that crossed the wall or the deadline.

## The paper a message is written on

Every message is a sheet on a desk, in the product's own palette: `packages/core/src/mail-templates/palette.ts` holds the
colours, and each one is a copy of a token in `apps/landing/src/styles/app.css` (`@theme`), named in a
comment beside it. `compose()` in `packages/core/src/mail-templates/shared.ts` builds the sheet — a manila tab carrying the
name, a red-pen rule, the subject as a serif heading, the paragraphs, and the endpoint on a slip of older
paper in a monospaced face. A template passes sentences and, where one line must not be skimmed, marks it
so the highlighter goes behind it; no template writes a colour, a font or a pixel.

- **Inline, always.** Every colour and size is an attribute on the element that uses it. Outlook's renderer
  drops a `<head>` stylesheet and ignores custom properties, so a shell that depended on either would arrive
  bare for a large share of readers. There is one `<style>`-free document: nothing to lose. The `box-shadow`
  on the sheet is the one enhancement Outlook simply ignores.
- **Faces that exist.** No `@font-face`: no client fetches a font to read a notification. The serif is a
  stack of what is already on the reader's machine, so the page's Libre Caslon Text is not the first choice
  here and nothing pretends it is.
- **Declared light.** `<meta name="color-scheme" content="light">`, and no dark stylesheet. An auto-inverted
  sheet is the one failure that makes a message unreadable rather than merely dull, and a client that
  repaints without honouring inline colours would put dark text on a dark card.
- **Contrast, measured** (AA for body text is 4.5:1): ink on paper 15.8, ink-soft on paper 8.6, ink on the
  slip 14.2, ink on the highlighter 13.6, ink on the manila tab 10.5, red pen on paper 5.1.
- **The plain-text part is the message, not a fallback.** It carries the same sentences undecorated, and
  `packages/core/tests/mail.test.ts` holds the two to each other, so a reader in a terminal loses nothing.
- **One mark, and it is the sentence that matters.** The highlighter goes on the line about a change the
  reader may not have made ("If this was not you…", "If you did not disconnect it…"), never on emphasis
  for its own sake. A test asserts exactly one mark per message and what it covers.
- **No images and no invented logo.** The repository holds no mail-safe asset; the wordmark is the tab's
  text. A template that wanted a picture would need that asset to exist first.

## The notice that a policy changed

`policy-updated` is the only message no customer action causes: the product owes it.
It goes out when `LAST_UPDATED` in `apps/landing/src/content/legal.ts` moves.

**It names both pages every time, whichever one moved.** One message covers the privacy policy and the
terms together — both on their own slip — so a customer never has to work out which of two mails
matters. The body says the page that changed carries the date at its top, which is true whether one
moved or both did, so the message never states something false about the page that did not move.

**It never describes the change.** A hand-written summary is a second copy of the policy, and the second
copy is the one that stays wrong after the page is corrected; a change big enough to explain needs a page
of its own, and this message points at it. That is also what keeps it a template: the copy serves every
future change and nothing is composed per version — the only var is the day.

- **It is sent by a request only a deploy can make, and by a script for an operator.** `/notices/policy`
  requires `POLICY_NOTICE_TOKEN` and nothing else reaches it; `scripts/notify-policy-change.ts` does the
  same work from a terminal for a day that was already published. There is still no customer-facing
  request that means "the policy changed": no tenant bearer opens this route, and the shared secret is
  not one the product ever issues. Both paths render the real template (so the notice is exactly what
  `packages/core/tests/mail.test.ts` exercises), mail only accounts that have an address and a connected key, and claim each
  send in `email_log` as `policy-updated` / `policy:<version>` — the version being the day the text
  changed. Run either twice and nobody is mailed twice; next month's version mails everybody again.
- **The deploy sends it, so changing the pages is the whole act.** The `landing` workflow's deploy job
  posts to `/notices/policy` on this Worker after the smoke test: publishing the pages is what tells the
  people they bind, and nobody has to remember a second step. The trigger can be that dumb because the
  key is the page's own day — a deploy that did not move `LAST_UPDATED` finds every recipient already
  claimed and answers `duplicate` for each, so a copy fix, a dependency bump or a redeploy of unchanged
  text mails nobody. The step runs after the smoke test because a failed notice must not leave the site
  unpublished; a red run is the page somebody reads.
- **The endpoint is on this Worker, not in the workflow.** A workflow that wrote `email_log` would need a
  Cloudflare token that can write the customer database, and the repo's rule is that the deploy token
  stays scoped to `wrangler deploy`. The Worker already holds the database and the Mailjet pair, so the
  notice lives here behind `POLICY_NOTICE_TOKEN` — a shared secret, not a customer credential, compared
  in constant time, refused the same way whether it is absent, wrong or unset. What a holder can do is
  bounded by the same claim as every other message: once per customer per published day.
- **The version is read, not supplied.** `LAST_UPDATED` is imported from the pages themselves, so the
  notice cannot name a day the page does not state, and the two can only disagree if `--version`
  overrides it deliberately — which exists for backfilling a day that was already published.
- **A claimed key is never sent over**, whatever its status. A `pending` row means a previous run died
  mid-flight and the person may already have the message, so a second copy is the mistake and clearing
  the row is the deliberate act.
- **It is `service`, not marketing**, and it carries no unsubscribe link for the same reason a receipt
  does not: it is the notice that makes a changed agreement reach the person it binds. A customer who
  wants out disconnects the key or asks for the account record to be deleted, which is what the marked
  sentence says.
- **Local by default.** Like `scripts/tenant-status.mjs`, it needs `--remote` to touch the deployed
  database, and it prints the database, the message and every recipient before it writes. `--dry-run`
  renders and lists without sending or claiming.
- **A test holds the copy to the page's own vocabulary**: the day in the pages' spelling, what changed,
  the reassurance that nothing about the key changed, and the absence of an unsubscribe link and an
  exclamation mark.
