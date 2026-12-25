# @zmcp/mcp-core

The MCP core of Eisora: the JSON-RPC protocol, the twenty Zotero tools, the Zotero client (reads, and versioned, batched writes), result shaping, the page-renderer client, library reach and object retention. It holds no hosted business code, so the hosted Worker and a single-user self-hosted server share one implementation.

It is TypeScript source with no build step. A host imports it and passes in two things:

```ts
import { handleMcpPost, type McpCoreEnv, type McpHost } from '@zmcp/mcp-core';

const response = await handleMcpPost(request, env, access, host);
```

- `env: McpCoreEnv` — the Zotero key, the optional library and style defaults, the renderer's URL and token, and `PDF_BUCKET`, an `ObjectStore` (the head/get/put/delete/list subset of an R2 bucket, which a Worker's `R2Bucket` already satisfies).
- `host?: McpHost` — optional hooks only a host can supply. Today that is `createDownloadLink` and `renewLease`; without the first `zotero_download_pdf` stores the copy and attaches no link, and without the second the core does no lease renewal between batch entries (a self-hosted host omits both).
- `access?: ZoteroAccess` — a per-request credential. Omitted, the core reads `env.ZOTERO_API_KEY` and serves one library.

Everything else is deliberately absent: authentication, tenants, quotas, the render gate and the download route belong to the app that calls this.

## Where to read next

- `AGENTS.md` — what this package owns, what it does not, and the invariants it enforces.
- `docs/host/01-host-interface.md` — what a host must provide, field by field.
- `docs/tools/01-adding-a-tool.md` — how to add a tool.
- `docs/boundary/01-what-stays-out.md` — what stays in `apps/mcp`, and why the core cannot import it.
- `tests/boundary.test.ts` — the test that fails if the core imports business code.

## Commands

```
bun run --cwd packages/mcp-core test
bun run --cwd packages/mcp-core typecheck
bun run --cwd packages/mcp-core lint
```

Licence: AGPL-3.0-only, as the rest of the repository.
