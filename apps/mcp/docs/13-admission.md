# Admission: who is in the beta

Anyone with a Google account can sign in. Admission decides who may then use
anything: without a row in `tenant_admissions`, a signed-in person is refused on
every path that hands a tenant its capability, and `/connect/state` tells them
they are waiting.

Admission is **not a term and not a payment**. The donation model replaced
prepaid terms, so nothing here expires, nothing is granted and there is no
`paid_until` to write. A row says "this account is in the beta" and survives
until an operator removes it; no route removes it.

Code: `packages/core/src/admissions.ts` (`AdmissionRepository`) over migration
`packages/core/migrations/0013_admissions.sql`. The gate is
`admissionRefused` in `apps/mcp/src/principal.ts`, called from
`continueWithTenant` and from the Connect routes.

## The refusal

```json
{
  "error": "Your account is not admitted to the beta yet. We will email you when it is.",
  "code": "not_admitted"
}
```

`403`, never `401`. A `401` says "your credential is bad", and a signed-in
person with a real session reads it as a broken login; `403` with a `code` says
the account is real and waiting. The existing `401` for a missing or unknown
credential is unchanged, and the new refusal does not replace any other check.

Where it applies:

| Path                                          | Unadmitted tenant                                                |
| --------------------------------------------- | ---------------------------------------------------------------- |
| `POST /mcp` (hand-provisioned token or OAuth) | `403 not_admitted`, before budget, render slot or Zotero         |
| `POST /connect/key`                           | `403 not_admitted`; no tenant row, no Zotero call, no encryption |
| `POST /connect/donate`                        | `403 not_admitted`                                               |
| `POST /connect/tokens/create`                 | `403 not_admitted`                                               |
| `POST /connect/tokens/revoke`                 | `403 not_admitted`                                               |
| `GET /connect/usage`                          | `403 not_admitted`                                               |
| `GET /connect/state`                          | `200`, `"admitted": false`                                       |

`/connect/state` is the one route that must answer rather than refuse: it is how
the person learns where they stand, and the dashboard renders a waiting state
from it. `GET /connect/tokens`, disconnect and sign-out are not gated either:
listing your own tokens, and leaving, must keep working for someone who is
waiting.

The gate runs in `continueWithTenant` after the suspended check and **before**
the credential is read, the render slot is taken and `consumeUsage` or
`consumeRate` runs. An unadmitted request therefore spends nothing: no
`usage_daily` row, no `usage_rate` row, no render slot, no upstream request.

`/connect/key` is checked against the id the account's tenant has or would have
(`admit.mjs` derives the same one), and the tenant row is created only after the
pasted key passes every check. A rejected key stores no tenant, as before.

## The migration and its backfill

`0013_admissions.sql` creates `tenant_admissions` (`tenant_id` primary key,
`admitted_at` epoch ms, `admitted_by` operator label, nullable `note`) and an
index on `admitted_at DESC`, then backfills every tenant that already exists at
a fixed instant (`1767225600000`) with `admitted_by = 'backfill'`.

The backfill is not a convenience: every tenant that was operating before this
gate was in the product by definition, and `acct_1` is the operator's own
account. Locking the operator out of their own beta is the first bug this would
ship. The instant is a literal, not `strftime('now')`, because a constant is the
same value in SQLite, in D1 and in a rebuilt test schema.

`tenant_id` has no foreign key: an admission may be recorded before its tenant
row exists, which is what lets an operator admit someone who has signed in but
not connected yet.

## The operator command

`apps/mcp/scripts/admit.mjs`, one tenant per invocation:

```sh
bun apps/mcp/scripts/admit.mjs --tenant alice@example.com --note "beta invite"
bun apps/mcp/scripts/admit.mjs --tenant acct_42
```

`--tenant` takes the tenant id or the address on `accounts.email`. An address is
resolved through `accounts`; an address naming several accounts, or an id naming
no tenant, is refused with the candidates rather than guessed at. An address
whose account has no tenant row yet is admitted under the id first sign-in will
create (`acct_<account id>`).

It writes to the deployed database through
`bunx wrangler d1 execute zotero-mcp-tenants --remote --command <sql>`, the
command the schema document already uses for a production step. No other script
in `apps/mcp/scripts` writes to D1 — `provision-tenant.mjs` prints SQL for a
human to apply — so this is the smallest mechanism that adds no dependency.
There is no `--all` and no file of tenants: one invocation is one decision about
one person.

It prints the tenant and its id, whether it was already admitted (a second run
keeps the first row and the first operator), and once the paragraph to send the
person:

> Your Zotero key is stored encrypted and its permissions are recorded. Your
> account email is kept, and copies of files are deleted seven days after they
> are made, including after you disconnect.

That paragraph is the other half of "told before pasting". There is no UI that
says it yet, so the command that lets someone in is also the command that hands
the operator the sentence to send.

## A new hand-provisioned pilot tenant

`provision-tenant.mjs` emits SQL for `accounts`, `tenants` and the token; it does
not admit. After applying that SQL, admit the tenant with `admit.mjs --tenant
<id>` — otherwise its token authenticates and is then refused by the gate.
