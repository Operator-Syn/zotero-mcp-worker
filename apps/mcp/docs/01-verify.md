# The read-only end-to-end check

`apps/mcp/scripts/verify.mjs` asks a running server the same questions a real client would and checks the answers against the actual library, not against an HTTP status. It is the second of the three verification levels; the unit suite is the first and the write check is the third, and a green one says nothing about the others.

## Running it

```bash
bun run verify                                          # http://127.0.0.1:8787
bun apps/mcp/scripts/verify.mjs https://zotero-mcp.syn-forge.com  # another endpoint
bun apps/mcp/scripts/verify.mjs https://zotero-mcp.syn-forge.com/mcp  # a full endpoint URL
```

The argument is a base URL or a URL already ending in `/mcp`; either works. With no argument it targets the local development server on port 8787, which is where it should be run while developing — a deployed Worker is production, not a test target.

It needs two things: an endpoint that is actually listening, and a real Zotero key behind it. A local endpoint runs in `TENANCY_MODE=off`, and wrangler does not load `MCP_AUTH_TOKEN` from `.dev.vars` (it is no longer in `secrets.required`), so start it with `bunx wrangler dev --var TENANCY_MODE:off --var MCP_AUTH_TOKEN:<token>`, the same token the script reads. The bearer token comes from `$MCP_AUTH_TOKEN` first, and if that is unset, from the `MCP_AUTH_TOKEN` line of `apps/mcp/.dev.vars`. Nothing in the script creates or changes anything.

## What it proves

Every group below is a real assertion printed as `PASS` or `FAIL` with the value that decided it.

- **Authentication is refused when it should be.** A request with no token, and one with the wrong token, are both rejected before anything else runs.
- **The protocol handshake works.** `initialize` returns a protocol version, a server name and the tools capability; `notifications/initialized` answers `202`; `server/discover` lists the supported versions; `GET` on the endpoint is `405` by design; the health route answers.
- **The tool catalogue is the one that was documented.** The listing holds exactly the twenty tools, every one declares an object input schema, and every one accepts `library` as an optional string. This is the check that catches a tool added to the code but not to `apps/mcp/scripts/verify.mjs`'s own expected list, which is the usual way a catalogue drifts.
- **Library routing answers honestly.** `zotero_libraries` returns at least the account library, the account library comes first, and every entry carries a permissions block saying whether the key may read and write there.
- **The read tools return real data.** Search returns item lines with eight-character keys, a fetched item carries the key that was asked for and a title, citations render, fulltext returns indexed text, and collections and tags list. A `200` with an empty body fails these.
- **The error edges hold.** An unknown tool returns a JSON-RPC error rather than an empty success, an unknown method returns `-32601`, and an unsupported protocol version returns `400`.
- **The modern request path works.** A version-pinned request without `initialize` still lists tools and calls one, a missing `Mcp-Method` header or a header/body version mismatch returns `-32020`, an unsupported version returns `-32022` with the supported list, a modern unknown method returns `404` with `-32601`, and an `Mcp-Name` header that disagrees with the body returns `-32020`.

## Reading the result

Each check prints one line, and the run ends with `All checks passed.` or `N check(s) failed.` The exit status is `0` when every check passed and `1` when any failed, so it can gate a release. A failure names the check and prints what came back, which is usually enough to tell a failing endpoint from a failing expectation.

## What it does not prove

It never writes, so it says nothing about create, update, trash, restore or permanent delete — that is [02-verify-write.md](02-verify-write.md). It also cannot prove anything about the deployment's D1 row, its encrypted credentials or tenant isolation while tenancy is off. And it runs serially: two runs against the same endpoint will not collide, but neither will it discover a race.

The full command table for this repository, including the unit and type gates, is in `AGENTS.md` at the repository root.
