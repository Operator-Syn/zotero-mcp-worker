# Operator scripts

Scripts in this folder talk to a live endpoint or emit production rows. They are
run by a human at a terminal, they are not part of the Worker, and the checks
that exercise their behaviour live in `../tests/`.

| Script                 | What it does                                                                                   | Mutates                       |
| ---------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------- |
| `verify.mjs`           | End-to-end read checks against a running MCP endpoint                                          | nothing                       |
| `verify-write.mjs`     | Create/update/trash/restore/delete round trip against a live library                           | real Zotero data, opt-in      |
| `provision-tenant.mjs` | Validates one customer Zotero key and prints the rows for a hand-provisioned pilot tenant      | nothing; it prints SQL        |
| `donate.mjs`           | Creates and sends one PayPal donation invoice naming the tenant; `--mark-paid` is sandbox-only | real invoice; sandbox payment |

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
