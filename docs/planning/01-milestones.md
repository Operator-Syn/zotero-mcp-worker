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

Billing is a flat prepaid fee, so nothing here meters for money. What remains is protecting
the deployment from one tenant consuming it.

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

- **An audit log of tenant-level actions** that excludes library contents — connect, disconnect, key
  rotation, term granted, tenant suspended. Whose action, when, and what changed about the tenant;
  never what is in their library.
- **Backups with a restore that has actually been drilled**, written down with timestamps. A beta
  tester's library key is the one thing they cannot get back from us if we lose it.
- **Terms and a privacy policy** that state what is stored — an encrypted Zotero key and its scopes,
  the account email, and how long any downloaded file survives — and how to have it deleted. A free
  beta still stores a credential and a mailbox, so this is beta-necessary, not launch polish.
- **Admission is an operator action**, one tenant at a time, with the person told what is stored
  about them before their key is pasted.
- A beta tenant's term is granted **long enough that the grace ladder cannot fire during the beta**.
  A tester whose account suspends on our schedule would report it as a bug, and they would be right.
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

**Evidence:** a two-tenant concurrent render that neither starves nor interleaves, a beta tenant
admitted without money and seen working in the token path, the restore drill written down with
timestamps, and the privacy page reachable before the first key is pasted.

**The beta opens when this lands.**

## M6 — Payment: terms now, provider after the beta

**The terms model is built alongside M5; the provider is integrated only after the beta.**

Prepaid terms, not subscriptions. One payment buys **1, 3 or 5 months**. The pricing decision is a
**flat hosting fee**: nothing scales with API calls, request volume or library size, and no charge
is made per Zotero request. One month exists so a customer can try the service as a customer before
committing; five is the longest term sold, which keeps the money a hosting decision rather than a
procurement one.

**Decided 2026-12-20: the payment provider is not integrated yet.** No PayPal business connection,
no checkout, no webhook. What is built is everything except the money, so that connecting a provider
later is a boundary and not a migration:

- The **terms model**: `paid_until` on the tenants table via a new append-only migration `0003`.
  `0001` is applied remotely and is never edited; it already carries
  `status IN ('active','read_only','suspended')`, which the grace ladder reuses rather than
  introducing a fourth state.
- A **payment adapter** interface with one working implementation that is not a payment provider: an
  operator-granted term, which is how every beta tenant is admitted and how a customer who pays
  another way is handled by hand. Signing a provider means writing a second implementation of that
  interface, not touching the gate.
- The **lifecycle cron** ships and is exercised by tests: 15 days of grace after `paid_until`, then
  suspend. That grace period is the only dunning this product does, by design.
- When a provider is connected, the grant is a completed capture moving `paid_until` forward and a
  refund or reversal moving it back, with webhook signature verification on the way in. Left unbuilt
  because a webhook endpoint nobody can test against a sandbox is a liability, not a feature.
- Decide what a lapsed tenant is told. The gate answers `401 unauthorized` for a suspended tenant
  deliberately, so that "suspended" is indistinguishable from "does not exist" and no token can be
  probed for existence — which means a paying customer whose prepay lapsed currently sees
  "unauthorized". Either the reminder emails carry the warning before expiry, or a valid token is
  allowed to read its own billing state. A tenant's own state is not someone else's, so allowing the
  second does not weaken the check.

**Evidence:** a term granted through the adapter and observed in the token path, the same term
expiring through grace into suspension on a compressed clock, and a tenant told to renew before it
does. No sandbox payment is required, because no provider is connected.

## Deliberately not built

- A web dashboard. The v1 surface is one Connect page plus the processor's own checkout.
- Team or shared-account tenancy. Group libraries already work because one person's key can
  reach them.
- Recurring subscriptions, proration and dunning. Prepaid removes all three; the 15-day grace
  period is the only reminder mechanism and there is no retry ladder.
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
