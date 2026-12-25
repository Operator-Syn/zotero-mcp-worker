# Write tokens: why a create can be retried

Every write this Worker makes converges when it is repeated, except one. An update carries
`If-Unmodified-Since-Version`, so a replay of a request that already landed is rejected rather than applied
twice. Trash and restore are `PATCH`es keyed by an existing item key, and a permanent delete is keyed by one
too. A create has no key to key on, so a client that times out after the request reached Zotero and then
retries creates a second item. MCP clients retry, and a duplicate item is a defect its owner cannot easily
undo.

`Zotero-Write-Token` is the one mechanism Zotero offers against that. This page records what the header
does, what this Worker sends, and the one trap in handling its answer.

## What Zotero does

Verified against the [v3 write requests documentation](https://www.zotero.org/support/dev/web_api/v3/write_requests).

| Property | Behaviour                                                                                                             |
| -------- | --------------------------------------------------------------------------------------------------------------------- |
| Shape    | An optional header holding a client-generated random 32-character identifier, in practice 32 hex characters.          |
| Scope    | Unversioned write requests only. `If-Unmodified-Since-Version` makes the token redundant, and Zotero says to omit it. |
| Window   | The server caches a successful token for **12 hours**.                                                                |
| Replay   | A request whose token is already cached is rejected with `412 Precondition Failed`.                                   |
| Payload  | The rejection carries **no object and no key**. It does not return the original create.                               |
| Failure  | A request that fails does not store its token, so a corrected retry may reuse it.                                     |

## What this Worker sends

Both create tools, `zotero_create_item` and `zotero_create_collection`, accept an optional `write_token`:

- Exactly 32 hexadecimal characters. Anything else — wrong length, wrong alphabet, a non-string — is refused
  before any library is resolved and before any request reaches Zotero, and the refusal states the rule.
  There is no trimming or truncation: a token that is not 32 hex characters is a mistake, not input to fix
  silently.
- Omitted, the server generates one per call with `crypto.getRandomValues`: 16 bytes as 32 lowercase hex
  characters. It is random, never derived from the draft, so two intentional creates of identical fields get
  different tokens and neither is mistaken for a replay of the other.
- Sent on creates only, and never beside `If-Unmodified-Since-Version`; the write client drops a token when a
  version is present, so no caller can pair them.

A create of more than 50 items costs more than one `POST`, and Zotero caches a token per request. The first
`POST` carries the call's token verbatim; later chunks derive theirs from it and the chunk index, which is
deterministic (a replay of the whole call is still recognised) and not payload-derived. The tool limit is 50
per call, so this only matters to a direct client call.

## The 412 trap

`packages/mcp-core/src/zotero.ts` treats a `412` on a versioned write as a stale version: it re-reads the object once
and re-applies the change. Doing that to a create is the duplicate the token exists to prevent. So the `412`
is split by cause:

| Request                               | `412` means                           | Response                                             |
| ------------------------------------- | ------------------------------------- | ---------------------------------------------------- |
| Carried `If-Unmodified-Since-Version` | The object changed since that version | Re-read once, re-apply once (unchanged behaviour).   |
| Unversioned, carried a write token    | That token already completed a create | **No retry.** Report the objects as already applied. |

The token case is `WriteTokenReused` (`code: "write_token_reused"`), and every object of that request lands in
`CreateOutcome.alreadyApplied`. There is no key to report — Zotero returns none for a replay — so the tool
does not claim a success it cannot back up. It reports the items as `items[N]: … the object already exists …
search the library for the item instead of creating it again`, and the call is a tool error, because nothing
was created now. A stale-version `412` on an update still re-reads exactly once.

This matters because the alternative failure is worse than sending no token at all: a retry after a rejected
replay makes a second item while reporting success.

## What the token does not do

- It is not a unique constraint. Two creates with different tokens still make two items, which is correct: the
  caller asked for two.
- It cannot catch a retry that carries a different token, or none. That is why the tools generate one per call
  and echo the rule in their descriptions; a client that omits the argument on a retry is unprotected.
- The protection ends with Zotero's 12-hour cache. A replay a day later is a new create.
- A create whose response was lost is still an unknown outcome when the token cannot be replayed (the client
  no longer has it); the existing "outcome unknown — verify before retrying" wording applies.
