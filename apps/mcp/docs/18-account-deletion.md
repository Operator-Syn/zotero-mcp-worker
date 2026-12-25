# Self-service account deletion (issue #324)

A signed-in person can schedule their account for deletion from the Connect page. The request records a durable
7-day grace period on the account, signs out every browser and ends every connected agent at once, and leaves the
Zotero key, tenant, usage counts and money rows in place until the grace period ends. A later Google sign-in during
the grace period can cancel the deletion. A successful request also sends a `farewell` service email naming the
scheduled date and the cancellation path; a failed revocation sends nothing until the retry succeeds. After 7
days the Worker's 15-minute cron purges the account's personal data and stored file copies, while kept money and
audit rows are anonymised under one per-account placeholder.

## Schema and core

Migration `packages/core/migrations/0028_account_deletion.sql` adds `accounts.deletion_requested_at` and
`accounts.deletion_scheduled_for` (epoch milliseconds, nullable), a partial index `accounts_deletion_scheduled` for
the due lookup, `connect_sessions.pending` (0 by default), and rebuilds `audit_events` without its foreign key to
`tenants` so anonymised audit rows survive the tenant delete. Migration
`packages/core/migrations/0029_account_deletion_purge_claim.sql` adds `accounts.deletion_purge_started_at`
(nullable epoch milliseconds) for the atomic purge claim. `AccountDeletionRepository` in
`packages/core/src/account-deletion.ts` owns:

- `request(accountId, nowMs)`: `COALESCE` keeps the first request's instants, so a repeat request cannot extend the
  grace period; the schedule is always `requestedAt + ACCOUNT_DELETION_GRACE_MS` (7 days).
- `state(accountId)` / `cancel(accountId)`: read the pending state and clear both columns; `cancel` returns false
  when a purge has claimed the account (`deletion_purge_started_at IS NOT NULL`), so the route answers `409`
  instead of clearing the request.
- `claimPurge(accountId, nowMs)` / `releasePurge(accountId, claim)`: the claim is one conditional `UPDATE` that
  only matches a due account with no live claim, and `ACCOUNT_DELETION_CLAIM_LEASE_MS` (15 minutes) lets a later
  sweep take over a claim left by a dead Worker. `releasePurge` hands the claim back after a failure before the row
  batch so the next sweep (or a cancel) sees the account.
- `dueAccounts(nowMs, limit)` / `tenantsForAccount(accountId)` / `deleteTenantTokens(accountId)`.
- `purge(accountId, placeholder, email, claim)`: one `db.batch()` that anonymises `email_log` (including the `account:<id>` farewell row), `kofi_donations`,
  `donation_invoices` and `audit_events` under `deleted-user-<16 hex>`; deletes `email_consent` and
  `email_unsubscribe_tokens` for the account email (lowercased and trimmed); then deletes `file_links`,
  `zotero_credentials`, `tenant_tokens`, `usage_daily`, `usage_rate`, `usage_notices`, `tenant_admissions`,
  `connect_sessions`, the account's tenants and the account row. Every statement matches only while the row still
  carries the held claim, and the closing account delete must change exactly one row or the call throws. `donation_events`, `donation_codes` and
  `kofi_donations.claimed_tenant_id` become NULL through their existing `ON DELETE SET NULL` keys; amounts,
  outcomes, spend state and unredeemed code capacity stay. The placeholder is generated with
  `newAccountDeletionPlaceholder()` — one fresh value per account, never reused.

## Routes on the MCP Worker

| Route                              | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /connect/account/deletion`   | Signed in: records the schedule idempotently, calls `AUTH.revokeAccountGrants(accountId)` and `AUTH.endAccountSessions(accountId)`, deletes the account's `tenant_tokens`, sends `farewell` once per `requestedAt` under `account:<id>` (only after revocation succeeds; a `502` sends nothing until retry), clears the Connect cookie and answers `200 { pendingDeletion: true, requestedAt, scheduledFor }`. |
| `DELETE /connect/account/deletion` | Signed in pending session: clears both columns, calls `AUTH.clearAccountPending(accountId)` and answers `200 { pendingDeletion: false }`; once a purge has claimed the account it answers `409` and clears nothing. Old sessions, grants and tokens stay dead.                                                                                                                                                 |
| `GET /connect/state`               | While pending, answers the pending shape with `pendingDeletion: true`, `requestedAt`, `scheduledFor`, the account email and no connected details; every other Connect route refuses with `403 { error: PENDING_DELETION_REFUSAL }`.                                                                                                                                                                            |
| `/authorize` and consent           | The authorization Worker refuses a pending account at the Google callback and at consent with `access_denied`.                                                                                                                                                                                                                                                                                                 |
| `/connect/signout`                 | Remains available on the pending notice; it ends the pending session like any other.                                                                                                                                                                                                                                                                                                                           |

`validateConnectSession` checks the account's pending state: a session created before the request (`pending = 0`)
is refused while the account is pending even if a stale KV or D1 copy still exists. A sign-in during the grace
period creates a session with `pending = 1`, which validates so the person can reach the pending notice, Cancel
deletion and sign-out; all other routes still refuse it through the pending check. The request deletes both KV and
D1 session copies; revocation uses the authorization Worker's provider API (`listUserGrants` paginated then
`revokeGrant(grantId, String(accountId))`).

## The cron purge

`apps/mcp/src/index.ts`'s `scheduled()` runs `purgeDueAccountDeletions(env, Date.now())` beside the invoice and
file-link sweeps, in its own `try/catch`. Up to `ACCOUNT_DELETION_PURGE_LIMIT` (25) accounts are processed per pass.
For each due account the order is intentional:

0. Take the purge claim (`AccountDeletionRepository.claimPurge`, one conditional `UPDATE`, with a 15-minute
   `ACCOUNT_DELETION_CLAIM_LEASE_MS` stale takeover). A cancel that landed after the snapshot makes it return
   false and the account is left alone; a cancel after it is answered `409`.
1. Re-revoke grants and end sessions through `AUTH` (a later sign-in during the grace period may have created
   another session).
2. Delete every R2 object under each tenant's prefix through `deleteTenantCopies` (`packages/mcp-core/src/retention.ts`).
3. Run `AccountDeletionRepository.purge` with the held claim, writing one `deleted-user-<random hex>` placeholder;
   every statement is guarded on the claim and the closing account delete must remove exactly one row.
4. Clear the pending KV marker (`AUTH.clearAccountPending`); a failure here is logged because the account and rows
   are already gone.

A failure in step 1, 2 or 3 releases the claim (`releasePurge`) and leaves the account due for the next 15-minute
sweep with its personal rows still intact; it never deletes D1 rows first. One account failing does not stop the
others. Normal retention still applies to R2 copies, and a run that fails R2 is retried.

## Tests and docs

- `packages/core/tests/account-deletion.test.ts` — schema columns, index and FK removal, idempotent request, due
  window, placeholder shape, and the purge batch across personal, kept, anonymised, email-consent and other-account rows.
- `apps/auth/tests/connect.test.ts` — pending sessions, stale session refusal, ending sessions, pending marker,
  cancel, and grant revocation through the provider API.
- `apps/auth/tests/oauth.test.ts` — pending refusal at the Google callback and consent.
- `apps/mcp/tests/account-deletion.test.ts` — request, cross-device revocation and pending refusals, cancel, the
  `farewell` mail once per request (duplicate/cancel silent, failed revocation silent until retry), the scheduled
  purge before/at the due instant, and retry after an auth RPC or R2 failure.
- `apps/dashboard/tests/jsdom/account-deletion.test.tsx` and `accountDeletionMotion.test.ts` — the Delete account
  control and confirmation, the notice and Cancel flow, and the motion rules.
- `apps/landing/tests/legal.test.tsx` — privacy and terms copy held to this code.
