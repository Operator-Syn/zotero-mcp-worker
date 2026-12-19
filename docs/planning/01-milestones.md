# Milestones — zotero-mcp as a multi-tenant service

Twelve weeks at roughly ten hours a week, starting Monday 2026-12-22. Every date below is the end of the week named beside it, and every milestone is gated on evidence rather than on effort spent.

The plan behind this is a paid service where each customer's agent reads that customer's own Zotero library. Today the repository is a single-tenant deployment: one bearer token, one library resolved from configuration. The milestones describe how it becomes many tenants without ever mixing them.

## Definition of done

A milestone is done when the evidence named under it exists and can be re-run by someone else. "It works on my machine" is not evidence, and neither is a green test written after the fact. Where a check is manual, the recorded output is the evidence.

## M0 — Architecture proven

**Week 1, ending 2026-12-28.**

The authorization-server choice is currently justified by third-party surveys, not by measurement. This milestone replaces the surveys with a running container.

- Stand up `node-oidc-provider` in a composed stack with Postgres, bound to loopback only.
- Register the application with Zotero's OAuth service (`zotero.org/oauth/apps`) — this is self-service and hands back a client key and secret, with no approval queue behind it, so it costs minutes rather than weeks and blocks only M3.
- Confirm from the discovery document itself: `authorization_endpoint`, `token_endpoint`, a registration mechanism (either `registration_endpoint` or `client_id_metadata_document_supported`), and PKCE in `code_challenge_methods_supported`.
- Send a token request with a `resource` that is not this server and confirm the resulting token is refused.

**Evidence:** the discovery document, the token claims, the full authorization transcript and the report that reads them, under `docs/planning/evidence/m0/`. Evidence is filed per milestone in a folder named for it, so later milestones add `m1/`, `m2/` beside it rather than scattering files through one directory.

**If it fails:** the fallback is a different provider and the schedule moves by however long that takes. This is why it is week one and not week nine.

## M1 — Tenancy

**Weeks 2–4, ending 2027-01-18.**

The tenant model, and the first point at which a bug can leak one customer's library into another's answer.

- D1 schema for accounts, tenants, linked Zotero applications and daily usage counters.
- Zotero API keys encrypted at rest with AES-GCM under a Worker secret; ciphertext only in the database, and nothing that touches a log.
- The `library` argument validated against what the caller's key can actually reach, read from `/keys/current` (`access.user`, `access.groups`) — never against a deployment default.
- Isolation tests written first: a call naming a library the caller cannot reach must fail with a clear error, not silently retarget.

**Evidence:** the isolation tests in the repository, plus a recorded manual attempt to reach a foreign library with a real key.

**Pilot gate:** this is the earliest point a handful of invited users could be provisioned by hand, without payment or caps. Week 3 is the target for that.

## M2 — Resource server

**Weeks 5–6, ending 2027-02-01.**

The Worker stops accepting a static bearer token and starts validating tokens from the authorization server.

- Protected Resource Metadata published at `/.well-known/oauth-protected-resource`, naming the authorization server.
- JWT validation: signature against the server's JWKS, then `iss`, `aud`/`resource`, `exp` and the granted scopes.
- `401` with a `WWW-Authenticate` challenge pointing at the metadata for a missing or bad token; `403` with a scope challenge for a token that is valid but insufficient.
- Google sign-in through the authorization server end to end.

**Evidence:** a request with no token, a request with a token minted for another audience, and a successful request, all captured.

## M3 — Connect Zotero

**Weeks 7–8, ending 2027-02-15.**

The piece that makes the service usable: a person signs in with Google, links their Zotero account, and their agent can read.

- OAuth 1.0a request-token, authorize and access-token steps implemented in the Worker, signed with HMAC-SHA1 through WebCrypto, so the resulting library key never crosses a network boundary on its way to encrypted storage.
- One Connect page: link, show the libraries reachable, disconnect (which must revoke the key with `DELETE /keys/<key>`).
- Read-only scopes by default (`write_access=0`). The write upgrade re-runs the handshake with `write_access=1` and replaces the stored key, because Zotero fixes scopes at key creation.

**Evidence:** a fresh account linked end to end, and a disconnect that leaves the key dead at Zotero's side.

## M4 — Metering and caps

**Weeks 9–10, ending 2027-03-01.**

- Daily weighted counters per tenant, with rendering weighted far above a text read.
- Hard caps enforced with a `429` that states the reset time; per-tenant rate limits underneath.
- Reset boundary as a single configured constant, not scattered through the code.

**Evidence:** a test that exhausts the cap and receives the reset time, and a second that proves the counters actually reset.

## M5 — Payment and terms

**Week 11, ending 2027-03-08.**

Prepaid terms, not subscriptions. One payment buys 3, 6 or 12 months.

- PayPal Orders checkout, with webhook signature verification.
- `CHECKOUT.ORDER.COMPLETED` or `PAYMENT.CAPTURE.COMPLETED` grants the term by moving `paid_until`; `PAYMENT.CAPTURE.REFUNDED` and `PAYMENT.CAPTURE.REVERSED` take it back.
- The lifecycle cron: 30 days of read-only grace after `paid_until`, then suspend.

**Evidence:** a sandbox payment granting months, a refund removing them, and a lapsed tenant observed going read-only on schedule.

## M6 — Hardening and launch

**Week 12, ending 2027-03-15.**

- A renderer queue so one tenant cannot starve another; the renderer is single-flight on one host today.
- An audit log of tenant-level actions that excludes library contents.
- Backups with a restore that has actually been drilled, not just configured.
- Terms of service and a privacy policy that state what is stored — an encrypted Zotero key, its scopes, and the account email.

**Evidence:** the restore drill written down with timestamps, and a two-tenant concurrent render that neither starves nor interleaves.

## Deliberately not built

- A web dashboard. The v1 surface is one Connect page plus the processor's own checkout.
- Team or shared-account tenancy. Group libraries already work because one person's key can reach them.
- Recurring subscriptions, proration and dunning. Prepaid removes all three.
- Marketing into the EU or UK. Prepaid makes the operator the merchant of record, and that tax position is not resolved.

## Gates outside the plan

Two things this plan does not control, both of which can stop launch after the code is finished.

1. **Zotero's terms of use for commercial access.** Their terms page returned no content when read on 2026-12-19. Their developer documentation steers third parties to OAuth, which is encouraging and is not a licence. Ask on `zotero-dev` before taking money.
2. **The Zotero OAuth application.** Approval is external, which is why it sits in week one.
