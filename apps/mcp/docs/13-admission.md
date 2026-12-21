# Admission: who is in the beta

The beta is **open** (Yashindo, 2026-12-21). Anyone with a Google account signs
in, pastes a Zotero key, and uses the product; nothing refuses them for not being
on a list. What remains is the record: `tenant_admissions` still says who was
admitted and when, so the operator can answer "is this person in" and so a closed
beta could be rebuilt from the list it already has.

Admission is **not a term and not a payment**. The donation model replaced
prepaid terms, so nothing here expires, nothing is granted, and there is no
`paid_until` to write. No route removes a row.

Code: `packages/core/src/admissions.ts` (`AdmissionRepository`) over migration
`packages/core/migrations/0013_admissions.sql`. The recording happens in
`admitIfNeeded` (`apps/mcp/src/principal.ts`).

## What the record says

| Where                                               | When it is written                                         |
| --------------------------------------------------- | ---------------------------------------------------------- |
| `continueWithTenant`, before anything is charged    | the first request a tenant makes with a working credential |
| `POST /connect/key`, after the credential is stored | the first key a person connects                            |

Both write the same shape: `admitted_by = 'open-beta'`, `note = 'first seen while
the beta was open'`, and `admitted_at` from the Worker's clock. `ON CONFLICT DO
NOTHING` means a row an operator wrote by hand is never relabelled by a later
sighting, and the first sighting's instant survives every request after it.

`/connect/key` admits **after** the key passes and the credential is stored, not
before the paste is read. A key Zotero rejects therefore creates neither a tenant
row nor an admission, and the two still appear together or not at all — which is
what the old pre-tenant check on a would-be id was protecting.

A failed write is logged (`console.error('admission: could not record', …)`) and
the request continues. Admission is bookkeeping now; a D1 hiccup must not lock a
customer out of something they are paying for, and the next request writes the
row.

## What was removed, and why

The gate this replaces was `admissionRefused`, a `403` with `code:
"not_admitted"`, called from `continueWithTenant`, `/connect/key`,
`/connect/donate`, `/connect/tokens/create`, `/connect/tokens/revoke` and
`/connect/usage`, with `/connect/state` answering `"admitted": false` so the
dashboard could render a waiting page.

Two things went with it, and neither is coming back by accident:

- **The waiting page**, whose last sentence was _We will email you when it is._
  The deployment cannot send email — there is no sending identity, no provider
  and no consent record behind that promise — so the sentence was a promise
  nothing could keep. It is gone rather than reworded. Email is a milestone now:
  `docs/planning/01-milestones.md`, M7.
- **The `admitted` field on `/connect/state`.** A field that is always `true` is
  a field that will lie the moment the beta closes again. The dashboard ignores
  it if an older Worker still sends it.

The `401` for a missing or unknown credential is unchanged, a suspended tenant is
still refused, and a tenant with no credential still gets its own `403` at
`/mcp`. Nothing else about the request path moved: admission was the first check
after the suspended one, and now it is a write in the same position.

What opening the beta does **not** do is make the product free of limits: the
daily cap, the rate bucket, the four render slots per tenant and the requirement
of a valid Zotero key all still apply, and the key is the real barrier — it needs
a Zotero account, so an account created to abuse the deployment still has
nothing to reach.

## The migration and its backfill

`0013_admissions.sql` creates `tenant_admissions` (`tenant_id` primary key,
`admitted_at` epoch ms, `admitted_by` label, nullable `note`) plus an index on
`admitted_at DESC`, then backfills every tenant that existed at a fixed instant
(`1767225600000`) with `admitted_by = 'backfill'`.

The instant is a literal, not `strftime('now')`, because a constant is the same
value in SQLite, in D1 and in a rebuilt test schema. `tenant_id` has no foreign
key: an admission may be recorded before its tenant row exists, which is what
lets an operator admit someone who has signed in but not connected yet.

## The operator command

`apps/mcp/scripts/admit.mjs` still works and is still the way to write a row by
hand — for a person admitted on someone's word, or to test the record:

```sh
bun apps/mcp/scripts/admit.mjs --tenant alice@example.com --note "beta invite"
bun apps/mcp/scripts/admit.mjs --tenant acct_42
```

`--tenant` takes the tenant id or the address on `accounts.email`. An address
naming several accounts, or an id naming no tenant, is refused with the
candidates rather than guessed at. It writes through `bunx wrangler d1 execute
zotero-mcp-tenants --remote --command <sql>`, one decision about one person per
invocation, and prints whether the row already existed (a second run keeps the
first) plus the paragraph to send that person about what is stored.

It grants nothing any more. It records a decision.

## A new hand-provisioned pilot tenant

`provision-tenant.mjs` emits SQL for `accounts`, `tenants` and the token; it does
not admit. Nothing needs it to: the first request with that token records the
admission. Run `admit.mjs --tenant <id>` only when the row should exist before
anyone has used the deployment.

## If the beta closes again

Rebuilding the gate is a commit with its own review, not a variable that can flip
by accident, and the list it would read already exists. The pieces to bring back,
in order: a refusal in `continueWithTenant` and the Connect routes, the
`admitted` claim on `/connect/state`, and a waiting page — and that page must not
promise an email unless M7 has actually shipped.
