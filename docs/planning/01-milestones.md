# Milestones — Eisora as a multi-tenant service

Twelve weeks at roughly ten hours a week. The schedule was anchored on Monday 2026-12-22; M0
and M1 were finished before week one began, so the remaining eight weeks are re-anchored from
that Monday. The finish line is a **free beta opening 2027-02-09**, after hardening is complete —
not a paid launch, and not a beta with the hardening deferred under it: payment is designed and
unconnected (M6), so the product ships to testers first and sells later. Every date below is the
end of the week named beside it, and every milestone is gated on evidence rather than on effort
spent.

The plan behind this is a hosted service where each customer's agent reads that customer's own
Zotero library. The repository now serves many tenants for reads and gated writes; what remains
is the authorization server, onboarding, caps, the hardening a beta needs, and — built
but unconnected — payment.

## Definition of done

A milestone is done when the evidence named under it exists and can be re-run by someone
else. "It works on my machine" is not evidence, and neither is a green test written after the
fact. Where a check is manual, the recorded output is the evidence.

## M0 — Architecture proven · done 2026-12-19

The authorization-server choice was justified by third-party surveys. It is now measured:
`oidc-provider@9.16.2` composed with Postgres, loopback only, with the discovery document,
token claims, transcript and report recorded under `docs/planning/evidence/m0/`.

All five verdicts PASS — the discovery document advertises authorization, token and JWKS
endpoints with a registration mechanism and PKCE `S256`; dynamic registration issues a client;
two resources produce two different `aud` values; a token minted for another resource is
refused by a validating resource server; and `resource` is enforced rather than recorded,
since a code granted for one resource cannot be redeemed for another.

One caveat carried into M2: a token request with **no** `resource` fails as `500
server_error` rather than as a token without an audience. That is a provider behaviour to work
around, not a design choice to rely on.

## M1 — Tenancy · done 2026-12-20

Merged on `main` at `83d1073`, gate green at 26 core + 309 MCP + 103 landing tests.

- D1 schema for accounts, tenants, credentials and daily usage; keys encrypted at rest with
  AES-GCM and the tenant id bound as additional authenticated data, so a ciphertext that
  opens under one tenant is refused under another — proven by provisioning a tenant and
  attempting the decrypt under a different id.
- The `library` argument validated against what the caller's key can actually reach, read from
  `/keys/current`. The gate refuses a suspended tenant, a `read_only` tenant's writes, and an
  un-opted-in tenant, all before any decryption or Zotero request.
- Isolation proven by a suite driven through the real request handler with a stubbed Zotero:
  cross-tenant reads, object-key namespacing, write gating and reach resolution. Its
  guarantees are checked by mutation — loosening the opt-in guard or relaying a 403 body kills
  named tests.
- Error bodies redacted, so a 403 cannot carry another library's id or a fragment of a key
  into the model's context, on the read path and the write path.
- Operator documentation a newcomer can act on: tenancy mode with the true refusal
  precedence, both R2 key shapes, the master-keyring format, and a provisioning script that
  emits a tenant without the plaintext key appearing anywhere.

**One claim is unproven**, and it is an upstream fact no stub can settle: whether Zotero
answers 403 or 404 for a library a key cannot reach. `apps/mcp/scripts/verify-isolation.mjs`
is the read-only attempt that settles it, and it needs a second identity — most cheaply a
second key on the same account, scoped to one group and not the other. Run it before quoting
the isolation guarantee to a customer, and file the result under `docs/planning/evidence/m1/`.

**Pilot gate:** hand-provisioned invited users are possible now, without payment or caps.

## M2 — Resource server

**Weeks 1–2, ending 2027-01-05.**

The Worker stops accepting a static bearer token and starts accepting tokens from an
authorization server the repository deploys itself.

**Measured, not assumed.** `docs/planning/evidence/m0/m0-workers-report.md` re-ran M0's five
questions against `@cloudflare/workers-oauth-provider@1.5.0` after the 2026-12-20 decision to
run on Workers rather than `node-oidc-provider` on a VPS. All five pass: discovery with PKCE
`S256` only, dynamic registration issuing a public client, `resource` genuinely enforced through
`validateToken` (a token for another resource returns `null`), opaque rather than JWTs, and KV
storage that survives a restart. Production CPU headroom is the one thing it could not measure.

Three facts from that report bind this milestone:

- Tokens are **opaque**, so the resource server validates them over a **Service Binding** to the
  authorization server. There is no JWKS and no JWT verification anywhere in this design.
- The protected-resource metadata is served **only** at the path-suffixed
  `/.well-known/oauth-protected-resource/mcp`. The bare path 404s, and the `401` names the
  suffixed URL, so a client discovers it without guessing.
- One Worker _can_ hold both roles. This plan splits them anyway.

**Why two Workers.** The Google client secret would otherwise live in the same deploy as the
Zotero keyring and the twenty tools that decrypt customer keys — two sensitive secrets sharing
one blast radius. Splitting means the auth Worker holds Google, the MCP Worker holds Zotero, and
neither can read the other's secret. The second reason is permanence: an issuer URL is baked
into every token and every client's discovery cache, so giving it its own hostname now avoids
either serving two issuers forever or invalidating every session later.

**Slice m2-auth-server — a new workspace, `apps/auth`.** The provider with a KV namespace bound
as `OAUTH_KV`, dynamic client registration, discovery at its own hostname (proposal:
`auth.syn-forge.com`; the `syn-forge.com` wildcard already covers it, so no DNS change), and a
real Google sign-in at `/authorize` with a consent step that shows what is being granted. Written
and tested to the same standard as every other workspace: its own `AGENTS.md`, `tests/`, `docs/`,
indexed in the onboarding map in the same commit. A `/authorize` that is a stub, or that trusts
callers behind a variable, is an authentication bypass with extra steps and must not exist even
temporarily.

**Slice m2-resource-server.** The MCP Worker wrapped as the resource server: tokens validated
over a Service Binding to `apps/auth`, the subject resolved to a tenant row (a verified token
with no tenant is `401`, never a new tenant), `401` naming the metadata URL for a missing or bad
token, `403` with a scope challenge for a valid token that lacks the scope. The tenant
bearer-token path stays unchanged for hand-provisioned pilot users; removing it belongs to M3,
because deleting the only working credential would mean rewriting the isolation suite's
assertions to make a slice pass, which is how a suite stops meaning anything.

**Evidence:** a request with no token, one with a token minted for another resource, and a
successful request, captured under `docs/planning/evidence/m2/`; a tenant resolved from a token;
and the auth Worker's discovery document as served.

## M3 — Connect Zotero

**Weeks 3–4, ending 2027-01-19.**

The piece that makes the service usable: a person signs in with Google, pastes their Zotero
key, and their agent can read.

Customers bring their own Zotero Web API key. Zotero's own documentation sanctions this —
third-party developers "should use OAuth to establish credentials or instruct their users to
create dedicated keys" — and OAuth 1.0a only exchanges for the same key that would end up in
encrypted storage anyway, so the handshake buys onboarding convenience, not a different
credential. It is a later refinement, not a milestone.

- One Connect page: paste a key, validate it, show the libraries it can reach, disconnect.
- **Validation at intake is the scope control.** `GET /keys/current` reports the key's
  permissions; a key broader than the tier bought is refused with the same refusal shape the
  tenant gate produces, so the customer learns the limit and nobody silently holds more
  access than the product sold. Permissions are recorded with the credential, and a key with
  no personal-library access is refused at paste time rather than at first use.
- Read-only is enforced by us, in the tenant `read_only` status, because a pasted key's
  scopes were chosen by the customer and cannot be narrowed after creation. Zotero fixes
  scopes at key creation; a customer who granted write still gets `zotero_delete_item`
  refused by our gate, not by Zotero.
- Disconnect deletes the stored credential and marks the tenant revoked. The customer's key
  remains theirs to delete at zotero.org; a service cannot revoke a key it did not create.

**Evidence:** a fresh account linked end to end with a real key, a key rejected at intake for
exceeding the tier, a read-only tenant refused a write, and a disconnect that leaves no
usable credential.

**If OAuth 1.0a is added later** (for conversion, not capability): request-token, authorize
and access-token signed HMAC-SHA1 through WebCrypto, the same `tenants` and `crypto` model,
and the key arrives without the customer handling it. Nothing in M3's storage or gate changes.

## M4 — Caps and fair use

**Weeks 5–6, ending 2027-02-02.**

Access is free and a donation buys a doubled allowance (M6), so nothing here meters for money. What
these counters protect is the deployment from one tenant consuming it.

- Daily weighted counters per tenant, with rendering weighted far above a text read — the
  renderer is single-flight on one host, so it is the scarce resource, not the API calls.
- Hard caps enforced with a `429` that states the reset time; per-tenant rate limits
  underneath, and the `Backoff` header honoured when Zotero asks for one.
- Reset boundary as a single configured constant, not scattered through the code.
- Object-storage retention: a defined lifetime for downloaded PDFs and rendered pages, since
  storage is the cost that grows silently and the first thing a librarian asks about.

**Evidence:** a test that exhausts a cap and receives the reset time, a second that proves the
counters reset, and a stored object observed disappearing at its retention boundary.

**Landed 2026-12-20.** The weighted counters, the `429` that names its reset instant, the
four-render concurrency gate and the `Backoff` handling came in M4's own slices before `main` was
protected; object retention in #18, per-tenant pacing in #31. Each evidence item is held by a
test: `apps/mcp/tests/gate.test.ts` exhausts the cap and reads back `resetAt` and `Retry-After`,
`packages/core/tests/usage.test.ts` starts a new day at zero with the old row still readable, and
`apps/mcp/tests/retention.test.ts` pins expiry to the millisecond either side of the boundary and
shows an expired copy deleted and re-fetched.

One honest limit on the third: the bucket's `copies-expire-7-days` lifecycle rule has never been
observed firing. R2 expiry is asynchronous and measured in days, so the seven-day promise is
enforced by the read path and the disconnect path with the rule as a backstop that only a real
aged object can demonstrate. `apps/mcp/docs/08-object-retention.md` holds the command that
inspects it; running that against the bucket is the check, not the test suite.

## M5 — Hardening, then the free beta

**Week 7, ending 2027-02-09.**

The product ships to testers as a **free beta**, and everything that makes a beta survivable is
built **before** it opens rather than patched under it. No money is collected: payment is designed
and unconnected (M6).

- **A renderer queue.** The renderer is single-flight on one host, so in a beta with more than one
  tester an unqueued render is already an outage for everyone else. This is the item that cannot
  wait, because the beta is exactly the load profile that exposes it.

- **An audit log of tenant-level actions** that excludes library contents — connect, disconnect,
  credential rotation, donation received, donation refunded. Whose action, when, and what changed
  about the tenant; never what is in their library. The vocabulary that carries no caller (a term
  granted, a tenant suspended) went with the prepaid model; the actions that exist and are still
  unaudited — access-token create and revoke, admission — are #25.
- **Backups with a restore that has actually been drilled**, written down with timestamps. A beta
  tester's library key is the one thing they cannot get back from us if we lose it.
- **Terms and a privacy policy** that state what is stored — an encrypted Zotero key and its scopes,
  the account email, and how long any downloaded file survives — and how to have it deleted. A free
  beta still stores a credential and a mailbox, so this is beta-necessary, not launch polish.
- **Admission is an operator action**, one tenant at a time, with the person told what is stored
  about them before their key is pasted. **Shipped (#30):** an allow-list in `tenant_admissions`,
  an unadmitted account refused `403 not_admitted` before any budget is spent, `/connect/state` the
  one route that answers it, `apps/mcp/scripts/admit.mjs` the one way a row is made after the
  migration's backfill, and the Connect page stating the four storage facts above the key field.
- **No term exists to lapse**, so no tester can be suspended on our schedule: donations replaced
  prepaid terms (M6), and nothing expires except a boost, which returns the tenant to the base rate.
- **A tester is warned before a limit bites**, on both surfaces, because a refusal is currently the
  first news: the boost ending at a week, three days and the day (#28, #109, #110), and the daily
  allowance at 50/75/90/when it is spent (#113, #115, #116). One notice per threshold, never one per
  call. The allowance half rested on #114, which settled that the cap is one pooled budget over two
  rows, so a percentage of the allowance is now an honest number.
- M4's caps are the load-bearing protection for a multi-tester beta: a tester who renders in a loop
  must hit their own ceiling, not everyone's.

### Scaling the renderer

Cloudflare carries the edge. Workers, Durable Objects and the queue scale without anything being
done here; the only component that must grow is the render service, because it is a container on a
VPS we run ourselves. That is why scaling is a decision about one service and not about the
deployment.

**The queue is the thing that knows capacity, and it grants a lease tied to a specific replica.** The
alternative — a Worker spreading requests across a list of replica URLs — is blind: a replica that is
slow or dead spends a full render timeout before the caller learns anything. A single hostname behind
a load balancer is better but still coarse, because the queue's ceiling becomes a guess at total
capacity and a saturated replica is invisible. With a lease per replica, a slot is real, a replica
that stops beating has its lease expire, and work is offered to capacity that actually exists.

Three consequences follow, and they are requirements rather than niceties:

- **Capacity is a product, not a constant.** `replicas × per-replica concurrency` is the number the
  queue admits against, so adding a container is a configuration change and not a redesign.
- **Health is a heartbeat, not a probe.** Each replica reports that it is alive with a free-slot
  count; a replica that stops reporting has its leases expire and its work re-offered. A probe that
  runs only when work is already in flight reports the failure as a customer timeout.
- **Scale on waiting, not on CPU.** A renderer at full CPU is doing its job. The signal that capacity
  is short is queue wait time sustained above the admissable budget.

**Cloudflare Containers were considered and deferred, not rejected.** They would remove the VPS and
scale instances on demand, and a Durable Object can address instances directly, which is the same
lease shape. But they need the Workers Paid plan at $5 a month, they bill per 10 ms of running time
against a 25 GiB-hour monthly allowance, and they put a cold start in front of a render that already
takes tens of seconds. The VPS is already paid for and already runs the container. Revisit this when
scaling out matters more than five dollars and a cold start.

**Open, and deliberate:** per-render duration and working-set cost are unmeasured, so no replica
count is committed here. Measuring one render is the precondition for every number above.

**Evidence:** the two-tenant concurrent render is measured and recorded —
`docs/planning/evidence/m5/two-tenant-render.md`, with the queue admitting one render at a time and
every page staying under its own tenant; the restore drill is written down with timestamps
(`docs/planning/evidence/m5/29-restore-drill.md`); a beta tenant is admitted without money by one
operator command and refused everything until then (proved in workerd, not yet by a real sign-in);
and the four storage facts now sit above the key field, so the privacy page is reachable before the
first paste.

**Still open on M5:** #113's warnings, which #114 has unblocked — the daily cap is now one pool over
two rows, so a refusal coincides with the meter reading 100% and a percentage of the allowance means
what it says.

**The beta opens when this lands.**

## M6 — Donations: what is built, and what the customer is told

**Revised 2026-12-21.** The section this replaces described prepaid terms — `paid_until` on the
tenants table, a 15-day grace ladder, suspension when it lapsed. Donations replaced that model on
2026-12-20 and none of it was built. What follows is the model that exists.

**Base access is free and never expires.** A donation doubles the daily allowance for thirty days
from the payment, and a second donation inside that window adds thirty more. There is no
`paid_until`, no grace, and no suspension on lapse: a tenant that stops donating keeps working at
the base rate, and the only thing that ends is the boost.

What is built:

- **PayPal invoicing** (`sandbox` while in beta, live by flipping one var and the secret pair
  together). `POST /connect/donate` creates and sends an invoice for the signed-in account and takes
  `{amount}` only — the tenant and the address come from the session, because an endpoint that mails
  invoices to an arbitrary address is an invoice cannon wearing the business name.
- **A customer reaches that route from the dashboard** (#151): the allowance drawer carries the
  donate control, which says what a donation buys before the payment, posts the amount as typed,
  shows the route's own sentence on a refusal and opens the `payUrl` it answered in a new tab while
  the page stays on screen (#157) — so the entrance needs no hand-made request, and nothing new is
  bound or deployed for it. The page stays because it is the only thing that will report the grant:
  the PayPal invoice has no return URL, so the drawer's poll is what tells the donor it worked.
- **The webhook is the only thing that grants.** `POST /paypal/webhook` verifies the delivery by
  postback against PayPal, answers `400` to anything unverified, records the event before it grants
  (PayPal retries for three days), and answers `200` to a legitimate event it ignores.
- **`tenants.boost_until` is the whole model**: thirty days per donation, accumulating, the boundary
  strict. `BOOST_MULTIPLIER` doubles the daily cap and the rate; `effectiveLimits` is computed once
  per request from one clock read.
- **A refund is recorded, never clawed back.** `INVOICING.INVOICE.REFUNDED` writes
  `donation_refunded` and leaves `boost_until` alone: a donation is not a purchase with a return
  policy (Yashindo, 2026-12-21).
- **Admission stays an operator action** (#30). The allow-list decides who is in the product; a
  donation decides only how much allowance they get while they are.

What the customer is told today: **the dashboard says it.** `/connect/usage` answers `boostUntil` and
`UsagePanel` names the day the boost ends and the days left, says `Donor boost ends today.` on its last
day, and says the day it ended once it has lapsed (#110) — so an allowance halving is explained rather
than silent. What is still missing is the timed warning (#28: a week before, three days before, and the
day it ends) and the tool-result half of it (#109), alongside the allowance thresholds at
50/75/90/when it is spent (#113, #115, #116).

Still open before M6 is finished:

- **The notices above**, which is the only customer-facing gap left in the money path.
- **The #114 question is settled**: the daily cap is charged as one pool over two rows, so
  `/connect/usage` reports exactly what the charge enforces and the allowance share cannot exceed
  100% with nothing refused. The allowance alerts (#113, #115, #116) can be honest now.
- **Going live**: a live PayPal app, a live webhook id, and `PAYPAL_API_BASE` plus the secret pair
  flipped in one change. Operator steps, not code.
- **What a suspended tenant is told** (#111): `status = 'suspended'` is only ever set by an
  operator. `/connect/state` answers the session's own tenant with `suspended: true` and the
  operator's note, or a sentence to act on; `/mcp`, `/connect/key` and `/connect/usage` keep the
  old opaque answers, so a credential still cannot be used to probe for a tenant's existence.
- **Suspending is an operator's lever** (#149): `scripts/tenant-status.mjs` writes the status, its
  instant and its note together with one audit row in a single D1 batch, and `resume` restores a
  named status. `0017_audit_suspension.sql` brought back the `suspended`/`resumed` actions and the
  `status` field that the two audit rebuilds had dropped, and the standing sentence now names the
  operator's address instead of an invitation email the deployment never sent.

**Evidence:** two paid sandbox invoices granted thirty and sixty cumulative days on `acct_1`, each
with a `donation_received` audit row; an unsigned delivery refused `400`; the donate route refusing
an unauthenticated call; and a schema built from every migration into an empty database.

## M7 — Email, built in slices

**Opened 2026-12-21, because the beta opened without it.**

The dashboard used to hold every signed-in stranger at a page that ended _We will email you when
it is._ That promise was the reason the wait was tolerable and it was the one thing the deployment
could not do: no sending identity, no provider, no consent record, no bounce handling. Opening the
beta retired the promise with the wait — anyone who signs in is in — so email is no longer a gate
on the beta. It is the channel the rest of the product assumes exists.

What it is now, 2026-12-21: **a rail, and four messages on it.** Mailjet sends from
`notices@eisora.syn-forge.com`, `sendMail` in `packages/core/src/mail.ts` (moved from `apps/mcp` by #249) is the one entry point, and
`email_log` holds one row per attempt, keyed so a retried request sends nothing twice (#134). The
welcome that would have run on key connect was retired as copy and replanned for first sign-in
(#135, #249); a Zotero key added or removed mails every time (#247); an access token created or
revoked mails every time (#248); every message is written on the product's own paper (#252). The
rest of the table below is still the plan.

### The sending identity, decided (#133)

Mailjet, chosen by the operator on 2026-12-21 over Cloudflare's `send_email` binding and Resend. What
settled it is a fact about this send rather than a claim about the others: **a message to an address
nobody verified in advance arrived.** A probe went from `notices@eisora.syn-forge.com` to
`operator.synaciel@gmail.com`, Mailjet answered `Messages[0].Status: success` with MessageID
`576460795832947710`, and Google's own `Authentication-Results` header on the delivered message reads
`dkim=pass`, `spf=pass`, `dmarc=pass`. A provider that delivers only to destinations verified in its
dashboard cannot carry a product whose customers are strangers, so the delivery is the whole argument.

The API is a plain HTTPS `POST https://api.mailjet.com/v3.1/send` with HTTP Basic auth
(`packages/core/src/mail.ts`), so the Workers carry no SDK and no new dependency. Mail volume is metered
by the provider and not by this product: `mail.ts` writes no usage row and charges nothing to a
tenant's allowance, so sending a message never spends the ten-thousand-a-day pool or takes a render
slot.

The from-domain is the subdomain `eisora.syn-forge.com`, with its own SPF
(`v=spf1 include:spf.mailjet.com include:_spf.mx.cloudflare.net ~all`), its own DKIM selector
(`mailjet._domainkey`) and its own DMARC record (`p=none`, reporting into Cloudflare's DMARC
aggregation). The apex carries its own SPF for its own providers and its own DMARC record, so the
isolation this slice asked for is not "the apex holds no mail records" — it is that the product's
identity is a name the apex's mail records cannot silently change.

The order matters, because each slice is only useful once the one before it is true:

| Slice                      | What it delivers                                                                                                        | Why it comes here                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| A sending identity         | A provider, a from-domain on the Cloudflare zone, SPF/DKIM/DMARC, and one message delivered to the operator's own inbox | Nothing else can be tested without a message that arrives                           |
| A mailer with a send log   | One `sendMail` entry point, one template renderer, one `email_log` row per attempt, idempotent on a key                 | Every later slice needs the same guarantees, and none of them should grow their own |
| A welcome on first connect | The one message a new customer gets: what the product does, what is stored, where the limits are                        | It replaces the paragraph an operator currently types by hand (`admit.mjs`)         |
| Consent and leaving        | What may be sent, what may not, an unsubscribe that is honoured, and where the record lives                             | Bulk mail before this is a one-way door                                             |
| Receipts                   | A donation receipt from Eisora, not only PayPal's                                                                       | Money already moves; the paper trail is PayPal's alone                              |
| Notices by email           | The allowance and boost notices (#28, #113, #115, #116) gain an email channel beside the in-product one                 | Last, because the product already says these things where the customer is           |

Two rules for all six: **a failed email never fails the request that caused it** (a sign-in, a
payment, a tool call), and **nothing is sent to an address that was not given by the person for
that purpose** — the address on `accounts.email` comes from Google sign-in, and using it for
marketing is a different consent from using it for a receipt.

## M8 — A customer can see their own money · opened 2026-12-21

**Opened because the money path tells the customer nothing they can look up.** A donation appears once,
as a sentence about the boost; after that the only record of what somebody paid is PayPal's own
dashboard and an operator's query. Somebody who gave a month ago, or twice in a month, or who wants to
know whether their payment cleared, has to ask a person.

**What exists to answer from.** `donation_invoices` — one row per invoice per tenant, the amount as an
exact decimal string, and a `status` that #164 makes true. `donation_events` — every delivery PayPal
sent and what came of it (`granted`, `refused:*`, `ignored:*`), which is the evidence a payment was
seen. `tenants.boost_until` — the only record of what the money bought. `audit_events` — the operator's
own record, which the customer never reads, and that is the whole reason the statement needs its own
route: a customer-facing page reading the audit is how an internal note leaks. And #154's codes, when
they land, are money too and belong in the same list.

**The four questions it answers.** What did I pay? When? Did it clear? What did it buy me?

**The rules it inherits rather than invents.**

- **The tenant comes from the session.** `AUTH.validateConnectSession`, never a query string, a body or
  a header. This is the one route in the product that returns money, so a caller must not be able to
  name another tenant.
- **The server's words.** A status is a word the route answers from a closed list; the page maps each
  one to a sentence and has a neutral one for a status it has never seen.
- **Currency lives on the row, and nothing sums across currencies** (#161). A count of donations is
  fine; a total has to name its currency.
- **Days come from `BOOST_DURATION_DAYS`,** never a literal, so the statement and `recordBoost` cannot
  disagree about what a donation bought.
- **No library contents.** Money and days. A statement is not a second copy of the customer's data.
- **Donations are not refundable, and a reversal is recorded anyway** (M6, owner's correction 2026-12-21).
  Nothing in the product offers, requests or promises a refund, and there is no refund flow. But PayPal can
  still reverse a payment — a dispute, a chargeback, or the operator refunding from their own side — and the
  row says `reversed` when it happens, because a page that keeps calling that money "paid" contradicts the
  customer's own PayPal statement. The word is `reversed`, not `refunded`: it is a fact about what the rail
  did, never an offer. The boost is not shortened either way.
- **A statement is not a receipt.** The receipt is one payment, complete and keepable (#170, and #137
  for the emailed one). This is the history.
- **It survives the credential.** Disconnecting removes the key, the copies and the tokens; a payment
  record is not a credential and outlives it (#172).

**Slices, in order.**

| Issue | What it delivers                                      | Waits on   | State     |
| ----- | ----------------------------------------------------- | ---------- | --------- |
| #161  | The currency on every stored amount                   | —          | landed    |
| #164  | `paid` means paid, in the grant's batch               | —          | landed    |
| #166  | `paid_at`, and a refund state the page can read       | #161, #164 | landed    |
| #168  | `GET /connect/payments`: the customer's own list      | #166       | landed    |
| #169  | The statement page, reached from the allowance drawer | #168       | landed    |
| #170  | One transaction in full: the receipt                  | #166, #168 | in review |
| #171  | A redeemed code appears in the same history           | #154       | open      |
| #172  | What the history says after the key is gone           | #168       | open      |
| #182  | An unpaid invoice expires, and a sweep closes it      | #166       | open      |
| #179  | Reconcile invoices paid before #164 with PayPal       | #164       | in review |

**The shape that has to hold.** One list, newest first, one row per payment, each naming its amount,
its currency, its status and the days it added. Nothing that looks like a balance: donations buy time,
not credit, and a running total invites a customer to think of it as money on account.

**Deliberately not built.** A wallet or a credit balance, because donations buy thirty days and there
is nothing to hold. PDF invoices, because PayPal issues the invoice and a second document from this
product would eventually disagree with it. Cross-currency totals. Operator analytics — that is #25's
audit, which answers a different question for a different reader. And a per-item breakdown of what the
allowance was spent on: that is usage, and the page already shows it.

**Done when** a customer with two donations, one of them reversed by PayPal, and one redeemed code opens the
statement and can read every line without asking anybody — and the page has never shown them another
tenant's money, a payment that is not theirs, or a single library title.

## Deliberately not built

- A web dashboard. The v1 surface is one Connect page plus the processor's own checkout.
- Team or shared-account tenancy. Group libraries already work because one person's key can
  reach them.
- Recurring subscriptions, proration and dunning. There is nothing to dun: nothing lapses, and the
  only reminder this product sends is the in-band notice that a boost is ending (#28). The 15-day
  grace period belonged to the prepaid model that was replaced.
- Marketing into the EU or UK. Prepaid makes the operator the merchant of record, and that tax
  position is not resolved. The commercial precedent in this market sells from the EU with VAT
  handled by a merchant-of-record processor, which is the shape to copy if this changes.

## Gates outside the plan

Two things this plan does not control, and either can stop launch after the code is finished.

1. **Zotero's terms of use for commercial access — accepted risk, 2026-12-20.** Their
   Terms of Service §6, read on
   2026-12-20, says: "Any commercial or promotional distribution, publishing or exploitation
   of the Services is strictly prohibited unless you have received the express prior written
   permission of CDS." The clause governs use of their service — not ownership of the
   customer's data, and not the software licence, since the AGPL permits commercial use of
   their code and says nothing about `api.zotero.org`.

   A comparable product exists commercially: a hosted Zotero MCP server charging from
   €69/year, listed in ChatGPT's plugin directory, with a per-user key encrypted at rest and
   an MIT self-hosted version. That establishes the model is live in the market; it does not
   establish permission, and from outside there is no way to tell whether permission was
   asked for, tolerated, or unnoticed.

   Yashindo's decision on 2026-12-20 was to proceed without requesting permission, on the
   ground that comparable commercial services already operate. That is recorded here as an
   accepted risk rather than a closed question: precedents demonstrate tolerance or silence,
   not consent, and "other services do it" is not a defence if CDS ever objects. The draft
   asking for a ruling is written and unsent at
   `03-projects/eisora/01-cds-permission-email-draft.md` in the vault, and the decision is
   reversible at any point before money is taken.

2. **A second Zotero identity**, for the foreign-library attempt described in M1. Without it
   the isolation guarantee is proven against a stub and not against Zotero, which is enough to
   ship a pilot and not enough to publish the claim.

OAuth application registration is **not** a gate: it is unneeded under the bring-your-own-key
model, and the API docs require no such approval for dedicated keys.
