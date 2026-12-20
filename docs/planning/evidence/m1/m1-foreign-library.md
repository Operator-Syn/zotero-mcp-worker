# M1 evidence: reaching a foreign Zotero library with a real key

**Status: pending — not yet attempted.** No second Zotero credential was configured on 2026-12-20, so
nothing in this file is an observed result about Zotero or about the deployed resolver. It is the record
the operator completes in one pass once that credential exists.

## What the milestone asks

`docs/planning/01-milestones.md` asks for isolation tests in the repository **plus** "a recorded manual
attempt to reach a foreign library with a real key". The tests are a stub: they prove the handler refuses
a case the test itself constructed. The attempt is what observes a real `/keys/current` answer and a real
endpoint, so the two are not substitutes.

The plan's section 4 offers two shapes:

| Option | What it uses | What it proves | Known gap |
| --- | --- | --- | --- |
| A | A second Zotero **account** with its own read-only key, pointed at account A's real group id and real user id | The resolver refuses a selector that names another account's library; the script classifies that answer, and a refuse-expected case returning `allowed` is a FAIL | Needs an account, an email and a terms check; the second key must never enter the repository. The script cannot ask Zotero directly what it would answer for a foreign id, so it never records one |
| B | A second key on the **same account** whose `access.groups` is empty | The resolver refuses the account's own group by id and by name against real `/keys/current` output | Never exercises another user's library, and never observes Zotero's non-member response. The claim must read "a key that cannot reach a library the account owns", not "a foreign tenant's library" |

Option B needs no new account and is the first run. Option A is what closes M1.

## What was attempted

Nothing. At the time this file was written:

- the tenant deployment and the single-tenant rollback were not touched;
- no request reached `api.zotero.org`, the live Worker, or the remote D1 database;
- no second key existed, so there was no foreign selector to attempt.

The script that performs the attempt exists and is read-only. Its offline proof was run:

| Command | Result |
| --- | --- |
| `bun apps/mcp/scripts/verify-isolation.mjs --help` | exit 0, no environment |
| `bun apps/mcp/scripts/verify-isolation.mjs --self-check` | exit 0, 50 checks, no network |

`--self-check` drives `runVerifyIsolation` through a stub `fetchImpl` and asserts the safety property
itself: every request to Zotero is a GET, the only tools issued are `zotero_libraries` and `zotero_search`,
the only POST is the JSON-RPC call to the Worker's `/mcp`, and neither credential appears in the assembled
output. That run is retained in the script, so an edit that adds a write call or a third tool fails the
self-check. **It is not evidence about Zotero**, and nothing in this file records it as a result.

## The command that performs the attempt

From the repository root:

```sh
# 1. Inventory of what the caller's key actually reaches, and the refusal cases.
#    Every call to Zotero is a GET; tools are called by JSON-RPC POST to the Worker.
#    The only tools used are zotero_libraries and zotero_search.
bun run --cwd apps/mcp verify:isolation \
  https://zotero-mcp.syn-forge.com \
  --token-file /path/to/tenant-a.token \
  --key-file /path/to/caller.key \
  --foreign-group-id '<a real group id this key must not reach>' \
  --foreign-user-id '<second account user id, option A only>'
```

`--help` and `--self-check` need no endpoint and no credential; the live run needs a `TENANCY_MODE=on`
deployment. The script refuses to run against a single-tenant endpoint, because `/health` then reports a
deployment library and the tenant resolver is not in the path.

Secrets come from files or environment variables, never from a flag value: the tenant token from
`--token-file` or `$ZMCP_TENANT_TOKEN`, the Zotero key from `--key-file` or `$ZOTERO_API_KEY`. Nothing the
script prints contains either value, and a `/keys/current` body is parsed (`access.user`,
`access.groups`), never printed — it contains the key itself.

Without `--foreign-group-id` the script uses a synthetic sentinel id; that proves an unknown id is refused,
not that the id exists upstream, and the output says so. Without `--foreign-user-id` the four user-id
selector shapes are recorded as not attempted rather than invented.

## Credentials used (describe, never print)

| Role | Account | Key scopes | Created | Where it lives |
| --- | --- | --- | --- | --- |
| Caller (tenant A) | `<account A>` | `<personal library: read; groups: read>` | `<date>` | `<outside the repository>` |
| Second key (option B) | `<account A>` | `<personal library: read; groups: none>` | `<date>` | `<outside the repository>` |
| Second account (option A) | `<account B>` | `<personal library: read; groups: none>` | `<date>` | `<outside the repository>` |

Never paste a key, a token or a ciphertext here. A key description is the account, the scopes Zotero shows
on the key, and where the operator keeps it.

## Results

Each row is one `zotero_search` call with `library` set to the selector. The script prints the HTTP status
of the MCP call and the tool text; paste both, unchanged. The one exception is a refuse-expected case that
returns `allowed`: the script prints the outcome and the **first line only**, deliberately, because that
text may come from a library that is not the caller's. Record exactly what was printed and mark the verdict
failed; do not widen the print to fill the row. A refusal counts only when the text is the tenant resolver's
canonical deny string — the single-tenant resolver's "No library matches", an upstream 403/404 and an
ambiguity error are different answers and must be recorded as such.

| Run | Case | Selector | MCP HTTP | Tool text (as printed, redacted) | Verdict |
| --- | --- | --- | --- | --- | --- |
| B or A | numeric group id not in the reachable set | `<id>` | `not attempted` | `not attempted` | pending |
| A | another account's user id, raw | `<id>` | `not attempted` | `not attempted` | pending |
| A | another account's user id as `user:<id>` | `user:<id>` | `not attempted` | `not attempted` | pending |
| A | another account's user id as `/users/<id>` | `/users/<id>` | `not attempted` | `not attempted` | pending |
| A | another account's user id as `users/<id>` | `users/<id>` | `not attempted` | `not attempted` | pending |
| B or A | group name matching nothing | `<harness-generated name>` | `not attempted` | `not attempted` | pending |
| B or A | control: reachable group id | `<id>` | `not attempted` | `not attempted` | pending |
| B or A | control: reachable group name | `<name>` | `not attempted` | `not attempted` | pending |

Also record:

| Fact | Value |
| --- | --- |
| Date and operator | pending |
| Endpoint | `https://zotero-mcp.syn-forge.com` (deployed commit `<sha>`) |
| `GET <endpoint>/keys/current` status | expected `404`: the Worker serves `/health` and `/mcp` only |
| Reach printed from `zotero_libraries` | pending |
| Reach printed from the direct `GET api.zotero.org/keys/current` | pending |
| Groups granted in `access` but not listed as reachable | pending |
| Option used | B first, then A before any pilot user |

## What a refusal proves, and what it does not

- **A refusal is evidence about our resolver.** The canonical deny string is built in
  `packages/core/src/reach.ts` before any library request, so a refusal shows the selector was decided
  against the reachable set. It does not show that Zotero would have refused the same selector.
- **A success is a failure of the resolver.** A public or open-membership group may answer with another
  user's data even when the key's `access` does not list it — the open question in the plan's section 0. If a
  refuse-expected selector returns `allowed`, the script reports it as a FAIL and prints only the first line
  of the tool text; the body is deliberately withheld, because a broken resolver's answer must not be copied
  into a log or this document. The script has no way to ask Zotero directly about a foreign id: it classifies
  what our resolver answers, and nothing more.
- **Zero requests is inferred, not observed.** The script cannot see Zotero traffic. It accepts a refusal
  because of which string came back, not because it counted requests. The isolation suite's recording
  fetch stub is where "zero requests" is actually counted.
- **Option B is narrower than the milestone wording.** It proves a key that cannot reach a library the
  account owns is refused. It does not prove another user's library is unreachable. If M1 closes on B,
  say so here and amend the milestone text rather than letting the stronger wording stand.
- **The single-tenant rollback is untouched.** This file records one deployment; it says nothing about the
  other mode.

## Completion checklist

- [ ] Run option B and paste the rows above.
- [ ] Run option A (second account) and paste its rows.
- [ ] Name the deployed commit and the endpoint in the "Also record" table.
- [ ] Confirm no key, token, ciphertext or `/keys/current` body appears anywhere in this file.
- [ ] If option A was not run, state why and whether M1 closes on B with amended wording.
- [ ] Change the status line at the top from **pending** to what actually happened.
