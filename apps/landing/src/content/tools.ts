export type ToolAccess = 'read' | 'write';

/** How a write tool can be undone. `permanent` tools refuse unless `confirm` repeats the target exactly. */
export type Reversibility = 'recoverable' | 'permanent';

export interface ToolDefinition {
  readonly name: string;
  readonly access: ToolAccess;
  readonly summary: string;
  readonly reversibility?: Reversibility;
}

/**
 * The catalogue the Worker exposes, in reading order. `tests/tools.test.ts` compares these names with the
 * ones declared in `packages/mcp-core/src/tools.ts`, so the page cannot advertise a tool the server does not have,
 * and the server cannot gain one the page forgets.
 */
export const TOOLS = [
  {
    name: 'zotero_libraries',
    access: 'read',
    summary: 'Every library the key can reach, with the permissions it holds on each.',
  },
  { name: 'zotero_search', access: 'read', summary: 'Search titles, creators and years, or the full text.' },
  {
    name: 'zotero_get_item',
    access: 'read',
    summary: 'The whole record: creators, venue, DOI, abstract, tags, collections and attachments.',
  },
  { name: 'zotero_list_children', access: 'read', summary: 'The attachments and notes filed under one item.' },
  { name: 'zotero_get_note', access: 'read', summary: 'A note, in full, as readable text or the stored HTML.' },
  {
    name: 'zotero_get_annotations',
    access: 'read',
    summary: 'A PDF’s highlights and page notes: the quoted text, the page and your comment.',
  },
  {
    name: 'zotero_download_pdf',
    access: 'read',
    summary: 'Keep a copy of a PDF attachment in the server’s own storage.',
  },
  {
    name: 'zotero_pdf_pages',
    access: 'read',
    summary: 'Render up to five pages of a PDF as images; one can come back for the assistant to look at.',
  },
  {
    name: 'zotero_citation',
    access: 'read',
    summary: 'Bibliography entries and in-text citations in any CSL style, built from the records.',
  },
  {
    name: 'zotero_fulltext',
    access: 'read',
    summary: 'Zotero’s indexed text of a paper, whole or in windows.',
  },
  { name: 'zotero_collections', access: 'read', summary: 'Your collections, with item counts.' },
  { name: 'zotero_tags', access: 'read', summary: 'Your tags, most used first.' },
  { name: 'zotero_create_item', access: 'write', summary: 'Add up to fifty items in one request.' },
  {
    name: 'zotero_update_item',
    access: 'write',
    summary: 'Change fields on existing items. A stale version is re-read and retried once, never overwritten blind.',
  },
  {
    name: 'zotero_trash_item',
    access: 'write',
    summary: 'Move items to the Zotero trash.',
    reversibility: 'recoverable',
  },
  {
    name: 'zotero_restore_item',
    access: 'write',
    summary: 'Put trashed items back in the library.',
    reversibility: 'recoverable',
  },
  {
    name: 'zotero_delete_item',
    access: 'write',
    summary: 'Delete items for good. Refused unless `confirm` repeats the keys exactly. No undo.',
    reversibility: 'permanent',
  },
  { name: 'zotero_create_collection', access: 'write', summary: 'Create a collection, nested if you like.' },
  { name: 'zotero_update_collection', access: 'write', summary: 'Rename or move a collection.' },
  {
    name: 'zotero_delete_collection',
    access: 'write',
    summary: 'Delete a collection for good. Refused unless `confirm` repeats the key exactly.',
    reversibility: 'permanent',
  },
] as const satisfies readonly ToolDefinition[];

export type ToolName = (typeof TOOLS)[number]['name'];

export function toolsWithAccess(access: ToolAccess): readonly ToolDefinition[] {
  return TOOLS.filter((tool) => tool.access === access);
}
