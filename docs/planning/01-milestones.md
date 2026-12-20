# Milestones — Eisora as a multi-tenant service

Twelve weeks at roughly ten hours a week. The schedule was anchored on Monday 2026-12-22; M0
and M1 were finished before week one began, so the remaining eight weeks are re-anchored from
that Monday and launch moves from 2027-03-15 to **2027-02-16**. Every date below is the end of
the week named beside it, and every milestone is gated on evidence rather than on effort
spent.

The plan behind this is a paid service where each customer's agent reads that customer's own
Zotero library. The repository now serves many tenants for reads and gated writes; what
remains is the authorization server, onboarding, caps, payment and launch.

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
authorization server it runs itself.

**Provider decision, 2026-12-20:** the authorization server runs on Workers as
`@cloudflare/workers-oauth-provider` (MIT, v1, built for remote MCP servers), not as
`node-oidc-provider` on a VPS. That removes a VPS, a Postgres instance and a TLS certificate
from a one-person operation. It also changes the design: the library's resource server accepts
a token and validates it over a **Service Binding** to the authorization server, rather than
verifying a JWT against a JWKS. M0's evidence was measured against the old provider, so it is
re-run for this one before any application code is written — the same discipline M0 exists
for, applied to a changed decision.

- Protected Resource Metadata published at `/.well-known/oauth-protected-resource` naming the
  authorization server, so a client that gets a `401` knows where to authenticate.
- The MCP endpoint wrapped so a request's token is validated over the service binding, and the
  subject it yields resolves to a tenant row. A verified token with no tenant is `401`, never
  a new tenant.
- `401` with a `WWW-Authenticate` challenge naming the metadata URL for a missing or bad
  token; `403` with a scope challenge for a token that is valid but insufficient.
- The tenant bearer-token path stays, unchanged, for hand-provisioned pilot users. Removing it
  belongs to M3, once a customer can obtain a token from the authorization server; deleting the
  only working credential would mean rewriting the isolation suite's assertions to make a slice
  pass, which is how a suite stops meaning anything.
- Google sign-in at the authorization server's `/authorize`, end to end.

**Evidence:** a request with no token, a request with a token minted for another resource, and
a successful request, all captured under `docs/planning/evidence/m2/`; plus
`docs/planning/evidence/m0/` re-measured for this provider, with a verdict that can say no.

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

## M5 — Payment and terms

**Week 7, ending 2027-02-09.**

Prepaid terms, not subscriptions. One payment buys 3, 6 or 12 months. The pricing decision is
a **flat hosting fee**: nothing scales with API calls, request volume or library size, and no
charge is made per Zotero request.

- PayPal Orders checkout, with webhook signature verification.
- `CHECKOUT.ORDER.COMPLETED` or `PAYMENT.CAPTURE.COMPLETED` grants the term by moving
  `paid_until`; `PAYMENT.CAPTURE.REFUNDED` and `PAYMENT.CAPTURE.REVERSED` take it back.
- A new append-only migration `0003` adds `paid_until` to the tenants table. `0001` is applied
  remotely and is never edited; it already carries
  `status IN ('active','read_only','suspended')`, which the grace ladder reuses rather than
  introducing a fourth state.
- The lifecycle cron: **15 days of grace** after `paid_until`, then suspend. That grace
  period is the only dunning this product does, by design.
- Decide what a lapsed tenant is told. The gate answers `401 unauthorized` for a suspended
  tenant deliberately, so that "suspended" is indistinguishable from "does not exist" and no
  token can be probed for existence — which means a paying customer whose prepay lapsed
  currently sees "unauthorized". Either the reminder emails carry the warning before expiry,
  or a valid token is allowed to read its own billing state. A tenant's own state is not
  someone else's, so allowing the second does not weaken the check.

**Evidence:** a sandbox payment granting months, a refund removing them, and a lapsed tenant
observed passing through grace and suspending on schedule.

## M6 — Hardening and launch

**Week 8, ending 2027-02-16.**

- A renderer queue so one tenant cannot starve another; the renderer is single-flight on one
  host today.
- An audit log of tenant-level actions that excludes library contents.
- Backups with a restore that has actually been drilled, not just configured.
- Terms of service and a privacy policy that state what is stored — an encrypted Zotero key,
  its scopes, the account email, and how long any downloaded file survives.

**Evidence:** the restore drill written down with timestamps, and a two-tenant concurrent
render that neither starves nor interleaves.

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
