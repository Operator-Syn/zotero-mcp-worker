# Operator scripts

Scripts in this folder talk to a live endpoint or emit production rows. They are
run by a human at a terminal, they are not part of the Worker, and the checks
that exercise their behaviour live in `../tests/`.

| Script                    | What it does                                                                                   | Mutates                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `verify.mjs`              | End-to-end read checks against a running MCP endpoint                                          | nothing                                       |
| `verify-write.mjs`        | Create/update/trash/restore/delete round trip against a live library                           | real Zotero data, opt-in                      |
| `provision-tenant.mjs`    | Validates one customer Zotero key and prints the rows for a hand-provisioned pilot tenant      | nothing; it prints SQL                        |
| `donate.mjs`              | Creates and sends one PayPal donation invoice naming the tenant; `--mark-paid` is sandbox-only | real invoice; sandbox payment                 |
| `admit.mjs`               | Admits one tenant to the beta by id or account email; prints the disclosure to send them       | one `tenant_admissions` row in remote D1      |
| `reconcile-donations.mjs` | Reads pending donation invoices back from PayPal and marks the paid ones; never grants         | `donation_invoices` rows, only with `--apply` |

## `provision-tenant.mjs`

Once per pilot customer, by a human. The script validates the customer's own
Zotero Web API key with `GET https://api.zotero.org/keys/current`, encrypts it
under `ZOTERO_KEYRING` with the tenant id bound as AES-GCM additional
authenticated data, and prints four `INSERT` statements: `accounts`, `tenants`,
`zotero_credentials` and `tenant_tokens`.

Run it from the repository root, after `bun install`, exactly as the example
below does. It imports `@zmcp/core`, which resolves to this workspace only
through the root `node_modules`; copied or run outside the repository, the same
specifier resolves to an unrelated `@zmcp/core` package on npm and the run dies
with a missing-export error. That failure is loud, but provisioning is a bad
moment to meet it.

```sh
export ZOTERO_KEYRING='{"1":"<base64 32-byte secret>"}'

# The customer's key and the tenant's bearer token, kept out of argv and shell
# history by living in files.
openssl rand -hex 32 > tenant-a.token
chmod 600 tenant-a.token

bun apps/mcp/scripts/provision-tenant.mjs \
  --tenant-id tenant-a \
  --key-file /path/to/customer.key \
  --token-file tenant-a.token \
  > tenant-a.sql

bunx wrangler d1 execute zotero-mcp-tenants --remote --file tenant-a.sql
```

The example mints the token on the operator's own machine with `openssl rand`,
so it did not arrive through any channel: hand its contents to the customer over
one you are willing to trust with a credential (not a chat message, not a
transcript), and delete `tenant-a.token` — the only plaintext copy — once they
have it. The token is supplied to the script, not minted by it: whatever
`--token-file` holds is the value the customer's agent will present, and the
script never prints it. The SQL contains only its SHA-256, so the token file is
the one copy of the credential and nothing in this repository can reconstruct
it. Generating the token inside the script was rejected: a printed secret lands
in terminal scrollback, shell history and any transcript of the session, while
an operator-provided file already exists in a place the operator controls.

`tenant-a.sql` is not plaintext, but it is customer data and has no use after it
is applied: it carries the tenant id, the account's natural key, the customer's
Zotero user id, the AES-GCM ciphertext and IV of their key, and the token's
SHA-256. Neither the ciphertext nor the hash is a credential on its own — the
ciphertext needs `ZOTERO_KEYRING` to decrypt, and the hash is not the token — so
disposing of the file is hygiene rather than incident response. Keep it out of
the repository, and delete it once `wrangler d1 execute` has applied it.

`--dry-run` validates the key, the keyring and the tenant id and prints a
summary without minting rows. `--keys-current-json <path>` replaces the network
call with a fixture, so the whole path runs offline; the fixture is either the
success body or `{"status": <n>, "body": <ignored>}` for a refusal.
`--help` works with no environment at all.

Nothing the script prints — stdout, stderr, any exit path — contains the Zotero
key, the keyring, the master secret or the bearer token. A rejected key is
reported as its HTTP status; the response body is never read or forwarded,
because it can confirm an account and name a library id.

Exit codes: `0` success or `--help`, `2` refused, `1` unexpected failure.

## `admit.mjs`

Admission is the operator's allow-list (issue #30): a tenant without a row in
`tenant_admissions` signs in and uses nothing. One invocation is one decision
about one person — there is no `--all` and no file of tenants.

```sh
bun apps/mcp/scripts/admit.mjs --tenant alice@example.com --note "beta invite"
bun apps/mcp/scripts/admit.mjs --tenant acct_42
```

`--tenant` takes the tenant id (`acct_<n>` for a signed-in account) or the
address on `accounts.email`. An address is resolved through `accounts`; one that
names several accounts, or an id that names no tenant, is refused with the
candidates rather than guessed at. An address whose account has not connected
yet is admitted under the id first sign-in creates (`acct_<account id>`).

Unlike `provision-tenant.mjs`, this script writes: it runs
`bunx wrangler d1 execute zotero-mcp-tenants --remote --command <sql>` from the
process, the same command the schema document uses for a production step. That
makes it the one script here that changes production data directly, so run it
deliberately and one tenant at a time.

It prints the tenant and its id, whether it was already admitted (a second run
keeps the first row and the first operator), and once the paragraph to send the
person: the key is stored encrypted, its permissions are recorded, the account
email is kept, and copies of files are deleted seven days after they are made,
including after disconnect.

`ADMIT_BY` sets the operator label stored in `admitted_by` (default `$USER`,
then `operator`). Exit codes: `0` success or `--help`, `2` refused, `1`
unexpected failure.

## `reconcile-donations.mjs`

For invoices that PayPal settled and D1 still calls `pending` (#179). Dry run by default.

```sh
export PAYPAL_API_BASE=https://api-m.paypal.com PAYPAL_CLIENT_ID=... PAYPAL_CLIENT_SECRET=...

bun apps/mcp/scripts/reconcile-donations.mjs --remote                      # read, print the plan, write nothing
bun apps/mcp/scripts/reconcile-donations.mjs --remote --tenant acct_21 --apply
```

`--remote` names the deployed database (local miniflare otherwise); every run prints which one it read and
the row counts by status before and after. `--since <ISO date>` and `--tenant <id>` narrow the rows. It
never grants a boost, and it lists every newly paid row with no `granted` delivery so a human can decide.
`apps/mcp/docs/12-donations.md` ("Reconciling invoices paid before the webhook wrote them") owns the rules.

Exit codes: `0` every row decided, `1` a row could not be decided or a write failed, `2` refused.
