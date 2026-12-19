# STATE

Where the work stands right now. Update this file when something is finished or blocked; it is the first thing a new session or a dispatched worker should read. Plans live in `docs/planning/`, and the reasoning behind decisions lives in the vault note `03-projects/zotero-mcp-saas/multitenant-plan.md` — this file does not repeat them.

Last updated: 2026-12-19.

## What the repository is today

A single-tenant Zotero MCP server on Cloudflare Workers. One bearer token, one library resolved from configuration with an optional `library` argument. Twenty tools: twelve read, eight write. Stateless, hand-rolled JSON-RPC, no MCP SDK.

- Live at `https://zotero-mcp.syn-forge.com/mcp`; the production `*.workers.dev` host 308-redirects to it.
- Deployed version `591a6ead` as of 2026-12-19.
- `zotero_fulltext` returns the entire indexed text by default; `maxChars` and `offset` take a window only when asked.
- The PDF renderer runs as a Docker container on the shared VPS at `https://pdf-render.yashindo.syn-forge.com`, loopback port 10120. Rendered pages and downloaded PDFs go to the `zotero-mcp-pdfs` R2 bucket.
- Two libraries are exercised in testing: personal `22589802` and group `6767052` (`Thesis_BJY`, the configuration default).

## Verified recently

- `npm run check` green: types, lint, and the full Vitest suite inside workerd.
- MCPJam compatibility: 34 of 34 hosts report `works`. Protocol conformance reports 26 of 84, with the same seven deliberate failures — the dual-era leniency that keeps older clients connecting. That posture is a decision, not a defect.
- Live full-text reads return a whole paper in one answer: 59,124 characters for `2TZF3ZAG`, 83,748 for `CTZ6FZ8W`, neither with a truncation marker.

## Not verified

- Whether a single ~84,000-character answer trips any host's message-size limit. It has not been exercised through Claude or ChatGPT since the default changed.
- The nginx JSON-413 response on the renderer host was installed but the post-fix request was never recorded.

## Repository state

Six commits on `main` are not pushed: `af05e09`, `e4b7c92`, `630de4f`, `f45807f`, `e573b18`, `63ae91f`. They include three new read tools, the R2 download and render tools, and the full-text default. Pushing them is a one-line decision nobody has made yet.

## Where this is going

A paid multi-tenant service: each customer's agent reads that customer's own library. The milestones are in `docs/planning/01-milestones.md` and the target for a sellable product is 2027-03-15, with a hand-provisioned pilot at the end of week 3.

The architecture splits two planes, and the split is the security property: an identity plane on the VPS (`node-oidc-provider` plus Postgres behind nginx at `auth.yashindo.syn-forge.com`) and a data plane on Cloudflare, where this Worker becomes an OAuth 2.1 resource server with D1 holding tenants and encrypted Zotero keys. No Postgres is reachable from the Worker.

## Next action

M0. Stand up the authorization-server container and prove from its own discovery document that it advertises a client-registration mechanism and honours the `resource` parameter. The whole design rests on that check, and the surveys that recommend it are third-party.

In parallel, and blocking nothing else: register the Zotero OAuth application at `zotero.org/oauth/apps`.

## Open decisions

1. **Cap numbers.** Shape is settled — daily, weighted, rendering far heavier than text reads. Values are not. Starting proposal: 60 tool calls and 3 rendered pages per day.
2. **Daily reset boundary.** UTC is simpler; Philippine time is kinder to whoever hits the cap at 23:00.
3. **Term prices** for 3, 6 and 12 months, and how steep the longer-term discount is.
4. **Whether to push the six local commits** as-is, or land them together with the first multi-tenant change.

## Blockers and risks

- **Zotero's commercial terms are unread.** `zotero.org/about/terms` returned a page with no content. Do not take money before asking on `zotero-dev`.
- **Cross-tenant read is the business-ending failure.** The `library` argument must be validated against the calling key's real reach. This is M1 and it is the one place a shortcut is not survivable.
- **The stored Zotero keys never expire.** Encryption at rest, revocation on disconnect, deletion with the account.
- **The renderer is single-flight on one host.** It will not survive concurrent tenants without a queue.
- **Prepaid makes the operator the merchant of record** for VAT and GST. Keep early customers where that is manageable.
