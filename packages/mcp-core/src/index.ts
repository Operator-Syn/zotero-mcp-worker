/**
 * The MCP core: the protocol, the twenty tools, the Zotero client, result shaping, the page-renderer client,
 * library reach and object retention. Importers read TypeScript source directly; there is no build step.
 *
 * This file is the whole public surface. A host app passes in a `McpCoreEnv` (what the core reads) and, if it
 * wants download links, a `McpHost`; it reaches nothing else here. `docs/host/01-host-interface.md`
 * says what each of those must do, and `AGENTS.md` says what may never be imported from here.
 */

export {
  ANNOTATION_SCAN_PAGES,
  ATTACHMENT_LOOKUPS,
  FLAG_SEARCH_PAGES,
  HOSTED_PACING_NOTE,
  MAX_ITEM_KEYS,
  NOTE_SCAN_PAGES,
  TAG_RESOLVE_CALLS,
  toolReadUnits,
} from './batch';
export type { DownloadLink, McpCoreEnv, McpHost, ObjectStore, StoredObject, StoredObjectBody } from './env';
export { handleMcpPost, MAX_BATCH, methodNotAllowed } from './mcp';
export type { ReachAccess, ReachGroup, ReachInput, ReachPermissions, ReachResult, ReachTarget } from './reach';
export { resolveReach } from './reach';
export { MAX_INLINE_PDF_BYTES } from './render';
export {
  DELETE_PAGE_CAP,
  deleteTenantCopies,
  isExpired,
  RETENTION_DAYS,
  RETENTION_MS,
  readCopy,
  tenantNamespace,
  tenantPrefix,
} from './retention';
export type { ToolContentBlock } from './tools';
export { asText, changesZotero, findTool, RENDER_TOOL_NAME, toolCatalog } from './tools';
export type { ZoteroAccess } from './zotero';
export { clearLibraryCache, resolveWriteConcurrency, tenantReach, ZoteroError } from './zotero';
