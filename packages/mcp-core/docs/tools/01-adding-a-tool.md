# Adding a tool

A tool is one entry in `src/tools.ts`. Nothing else needs registering: `toolCatalog()` and `findTool()` read the list at the bottom of the file, and `src/mcp.ts` dispatches through them.

1. **Decide whether it changes Zotero.** `changesZotero` is the one predicate the hosted gate uses for scope and opt-in, so a tool that can change a Zotero object must be a write for it, whatever `readOnlyHint` says (see `AGENTS.md`). A tool that only stores a copy in the object store is a read for the gate and keeps `readOnlyHint: false` for the client.
2. **Write the definition** as a `ToolDefinition`: `name` (`zotero_` plus a verb), `title`, a `description` that claims no more than the code does, `annotations`, a JSON-schema `inputSchema`, and `run(env, args, signal, access, host)`.
3. **Resolve the library once, explicitly.** Take the optional `library` argument, call `resolveTarget`, and pass the target to every client call. No code path derives a library on its own.
4. **Go through the client.** Reads use `zget`; every mutation uses the write client in `src/zotero.ts`, which owns batching, concurrency and version handling. A handler never calls `fetch` against Zotero. A write is reported only after it is read back.
5. **Shape the result** with `src/shape.ts`; return a string, or content blocks for images and files, within the byte budgets in `src/render.ts`.
6. **Reach the host only through `env` and `host`.** Any new need is a field on `McpCoreEnv` or an optional method on `McpHost`, documented in `docs/host/01-host-interface.md`.
7. **Add the tool to the list** at the bottom of `src/tools.ts`, and to the three places that count them: the tools table in `apps/landing/src/content/tools.ts` (held by `apps/landing/tests/tools.test.ts`), the twelve-read/eight-write split that test asserts, and `apps/mcp/docs/19-tools.md`.
8. **Test it** in `tests/` beside the others: stub Zotero at `fetch` with `vi.stubGlobal`, use the local `PDF_BUCKET` if it stores anything, and name the failure each test would catch. Run `bun run --cwd packages/mcp-core test` and the root `bun run check`.

The twelve-read/eight-write split is asserted, not decorative: a tool added without the page and the doc moves fails the landing test.
