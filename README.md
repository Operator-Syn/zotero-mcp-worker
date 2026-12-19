# zotero-mcp-worker

A read-only [MCP](https://modelcontextprotocol.io) server that exposes a Zotero library through the **Zotero Web API**, running on Cloudflare Workers.

## Why this exists

Zotero's local API (`127.0.0.1:23119`) only answers on the machine running Zotero. Cloud-hosted clients — Claude Duet, claude.ai custom connectors, anything that reaches tools over the public internet — can never see it. Cloudflare Duet in particular inherits the connectors on your Claude account, and custom connectors must be reachable `https://` endpoints.

So this Worker sits in the middle: it holds a Zotero **Web API** key as a secret and speaks MCP over Streamable HTTP. Nothing on the client side touches your Zotero install.

## Tools

| Tool                 | What it does                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `zotero_search`      | Search titles/creators/years (or full text with `qmode: everything`); returns `KEY \| Author (Year) \| Title \| type` lines |
| `zotero_get_item`    | Full record: creators, venue, DOI, abstract, tags, collections, attachments, in-text citation                               |
| `zotero_citation`    | Render bibliography entries + in-text citations in any CSL style, from the records                                          |
| `zotero_fulltext`    | Read Zotero's indexed PDF text for an item or attachment, with an explicit truncation marker                                |
| `zotero_collections` | List collections with keys and item counts                                                                                  |
| `zotero_tags`        | List tags with item counts, most used first                                                                                 |

Every tool issues `GET` only. There is no write path.

## Setup

1. **Create a Zotero Web API key** at <https://www.zotero.org/settings/keys> → _Create new private key_. Grant **read** access to the library you want exposed (and to the specific group, if the items live in a group library). Read-only is the point — this server has no use for write scope. Note the numeric **userID** shown on the same page; you need it to look up a group id.
2. **Find the library id.** Personal library → your userID. Group library → `/groups` in the API; the group `id` is the numeric one, not the name.
3. **Install and set secrets:**

```bash
npm install
cp .dev.vars.example .dev.vars     # for local dev, then edit
npx wrangler login                 # once
npx wrangler secret put ZOTERO_API_KEY
npx wrangler secret put MCP_AUTH_TOKEN   # openssl rand -hex 32
```

4. **Set the library in `wrangler.jsonc`** (`ZOTERO_LIBRARY_TYPE` = `group` or `user`, `ZOTERO_LIBRARY_ID` = the numeric id). Then `npm run cf-typegen` if the bindings changed.

## Checks

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # biome check .   (add --write to fix)
npm test            # vitest, inside the real Workers runtime
npm run verify      # MCP against a running endpoint
npm run check       # typecheck + lint + tests
```

`npm test` runs in workerd via `@cloudflare/vitest-plugin`, so a passing suite means the Worker itself answered. `tests/shape.test.ts` covers the formatting helpers; `tests/mcp.test.ts` drives the real request path through `SELF.fetch` and stubs Zotero at the global `fetch` boundary. `scripts/verify.mjs` is the end-to-end check against real library data, and it is the only one of the three that proves the Zotero integration.

## Dependencies

Kept deliberately small:

| Dependency                  | Why it earns its place                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `wrangler`                  | Build, dev and deploy. Mandatory.                                                                        |
| `@cloudflare/vitest-plugin` | Unit and protocol tests in the real Workers runtime, ~1s for the suite. This is the iteration-speed win. |
| `vitest`                    | Test runner. Pinned to `^4.1.12`; the plugin also supports `^5`, but no 5-only feature was needed.       |
| `@biomejs/biome`            | One tool for lint and format, no plugin graph to maintain.                                               |
| `typescript`                | Types over the Worker source and tests.                                                                  |

Deliberately **not** added: the MCP TypeScript SDK (the protocol layer here is ~250 lines with every rule visible, verified against the spec, and dual-era support in the SDK would need auditing first), `zod` (hand-written argument checks return better messages to the model for six tools), and `hono` (two routes). None of them solved a problem this server has.

`scripts/verify.mjs` asserts behaviour, not just status codes: it checks that auth is enforced, the handshake negotiates, all six tools are listed, a search returns real item keys, a record round-trips, a citation renders, indexed full text comes back, and that unknown tools, unknown methods, a bad protocol version and `GET /mcp` fail the way the spec says they should. Point it at a deployment by passing the URL: `node scripts/verify.mjs https://zotero-mcp.<subdomain>.workers.dev/mcp`.

## Deploy

```bash
npm run typecheck
npm run deploy
```

The Worker is published at `https://zotero-mcp.<your-subdomain>.workers.dev`. `GET /health` is unauthenticated and returns `{"ok":true}`; everything else needs the bearer token.

## Connect it to Claude

On **claude.ai** (the connector belongs to your account, which is what Duet reads):

1. Settings → **Connectors** → **Add custom connector**.
2. URL: `https://zotero-mcp.<your-subdomain>.workers.dev/mcp`
3. Sign-in method: **API key** → send as `Authorization: Bearer <MCP_AUTH_TOKEN>`.
4. Save, then ask Duet which tools it has from that connector. It should list the six above.

## Security notes

- `MCP_AUTH_TOKEN` is required. Requests without it get `401`; if the secret is missing entirely the Worker returns `500` rather than serving the library to everyone.
- Use a **read-only** Zotero key. The server cannot write, but the key is what bounds the blast radius if the token leaks.
- Published on `workers.dev`, the URL is public. The token is the only access control — treat it like a password, and rotate it with `wrangler secret put` if it is ever exposed.
- A shared group library is visible to every collaborator on it; anyone holding the token reads all of it.
- `ZOTERO_API_KEY` and `MCP_AUTH_TOKEN` live only in Worker secrets. `.dev.vars` is gitignored.

## Layout

```
src/index.ts   routing + bearer-token auth
src/mcp.ts     JSON-RPC 2.0 / Streamable HTTP (stateless, no session id)
src/tools.ts   the six tools, argument validation, output shaping
src/zotero.ts  Zotero Web API client (GET only)
src/shape.ts   record types and LLM-friendly formatting
scripts/verify.mjs  end-to-end MCP verification over real HTTP
```
