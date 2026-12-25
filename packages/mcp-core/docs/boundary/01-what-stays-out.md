# What stays out of the core

The core exists so a second server can import it without the hosted service. These are the parts of `apps/mcp` that stay behind, and the seam each uses.

| Stays in `apps/mcp`                                             | Seam                                                                                                                       |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Routing, CORS, `/connect/*`, `/kofi/*`, cron (`src/index.ts`)   | The app calls `handleMcpPost` for `POST /mcp` and `methodNotAllowed` for the rest.                                         |
| Tenants, the OAuth and operator gate (`src/principal.ts`)       | The gate builds a `ZoteroAccess` and passes it as `access`. The core never learns what a tenant row is.                    |
| Daily caps, rate pacing, render gate and queue                  | Charged before the call, from `findTool`, `changesZotero` and `MAX_BATCH`, which the core exports for the purpose.         |
| What a client is told about the hosted limits (`src/pacing.ts`) | `McpHost.pacingNote`. The core appends it to the three costed tools and the instructions, and carries no such text itself. |
| Download links (`src/filelinks.ts`, the `/files/<token>` route) | `McpHost.createDownloadLink`. `fileLinkHost(env)` supplies it for tenant requests.                                         |
| Disconnect and account deletion                                 | `deleteTenantCopies(env, tenantNamespace(id))` from the core, called by the app.                                           |
| Donations, PayPal, Ko-fi, mail, notices, account deletion       | None: the core does not know they exist.                                                                                   |
| D1, the keyring, Durable Objects, the service binding to auth   | None.                                                                                                                      |

## Why a test and not a convention

`@zmcp/core` is the other place business code lives, and it re-exports reach and retention from here, so the dependency runs one way: `apps/mcp` and `@zmcp/core` import the MCP core, and the MCP core imports neither. A cycle would also make the core import D1 types, which a Bun host does not have. `tests/boundary.test.ts` scans every `src/` import and `package.json` and fails on `@zmcp/*`, `apps/`, a path leaving `src/`, an absolute path or `cloudflare:*`.

If a change needs something from the app, the answer is an interface in `src/env.ts` that the app implements, not an import.
