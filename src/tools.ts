/**
 * Tool definitions and handlers. Every tool is read-only: the Worker has no
 * code path that issues anything but a GET to the Zotero Web API.
 */

import {
  authorYear,
  clip,
  htmlToText,
  summaryLine,
  venueOf,
  type ZoteroCollection,
  type ZoteroItem,
  type ZoteroItemData,
  type ZoteroTag,
} from './shape';
import { zget } from './zotero';

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  annotations: ToolAnnotations;
  inputSchema: Record<string, unknown>;
  run(env: Env, args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}

/**
 * Every tool here is a bounded read of one library, so the same hints hold for
 * all six: nothing is written, repeated calls return the same answer, and the
 * data set is closed (a fixed group library, not an open-ended world).
 */
export const READ_ONLY_HINTS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export interface ToolAnnotations extends Readonly<typeof READ_ONLY_HINTS> {
  title: string;
}

const DEFAULT_STYLE = 'apa';
const MAX_LIMIT = 50;

// ---------------------------------------------------------------------------
// Argument helpers — a bad argument must fail with a message the model can act
// on, not with a 500.
// ---------------------------------------------------------------------------

function requireString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`"${name}" is required and must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`"${name}" must be a string`);
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  name: string,
  allowed: readonly T[],
): T | undefined {
  const value = optionalString(args, name);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`"${name}" must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function optionalInt(args: Record<string, unknown>, name: string, fallback: number, min: number, max: number): number {
  const value = args[name];
  if (value === undefined || value === null) return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`"${name}" must be a number`);
  const rounded = Math.trunc(parsed);
  if (rounded < min || rounded > max) throw new Error(`"${name}" must be between ${min} and ${max}`);
  return rounded;
}

function requireStringArray(args: Record<string, unknown>, name: string, max: number): string[] {
  const value = args[name];
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`"${name}" is required and must be a non-empty array of item keys`);
  }
  if (value.length > max) throw new Error(`"${name}" accepts at most ${max} keys per call`);
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`"${name}" must contain only non-empty strings`);
    }
    return entry.trim();
  });
}

function styleArg(args: Record<string, unknown>, env: Env): string {
  return optionalString(args, 'style') ?? env.DEFAULT_STYLE ?? DEFAULT_STYLE;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const searchItems: ToolDefinition = {
  name: 'zotero_search',
  title: 'Search the Zotero library',
  annotations: { ...READ_ONLY_HINTS, title: 'Search the Zotero library' },
  description:
    'Search the Zotero library and return one line per matching item (key, author year, title, item type). ' +
    'Search runs over titles, creators and years by default; set qmode to "everything" to include full text. ' +
    'Returns at most `limit` items — use the key with zotero_get_item, zotero_citation or zotero_fulltext.',
  inputSchema: {
    type: 'object',
    properties: {
      q: { type: 'string', description: 'Search terms. Omit to list the most recently modified items.' },
      qmode: {
        type: 'string',
        enum: ['titleCreatorYear', 'everything'],
        description:
          'titleCreatorYear (default) matches title, creators and year; everything also matches full text and other fields.',
      },
      itemType: {
        type: 'string',
        description: 'Restrict to one Zotero item type, e.g. journalArticle, conferencePaper, book.',
      },
      tag: { type: 'string', description: 'Restrict to items carrying this exact tag.' },
      collection: { type: 'string', description: 'Restrict to a collection key (see zotero_collections).' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_LIMIT,
        description: `Items to return, 1-${MAX_LIMIT}. Default 15.`,
      },
      sort: {
        type: 'string',
        enum: ['dateAdded', 'dateModified', 'title', 'creator', 'date'],
        description: 'Sort field. Default dateModified.',
      },
      direction: { type: 'string', enum: ['asc', 'desc'], description: 'Sort direction. Default desc.' },
    },
    additionalProperties: false,
  },
  async run(env, args, signal) {
    const q = optionalString(args, 'q');
    const qmode = optionalEnum(args, 'qmode', ['titleCreatorYear', 'everything'] as const);
    const itemType = optionalString(args, 'itemType');
    const tag = optionalString(args, 'tag');
    const collection = optionalString(args, 'collection');
    const limit = optionalInt(args, 'limit', 15, 1, MAX_LIMIT);
    const sort = optionalEnum(args, 'sort', ['dateAdded', 'dateModified', 'title', 'creator', 'date'] as const);
    const direction = optionalEnum(args, 'direction', ['asc', 'desc'] as const);

    const path = collection ? `/collections/${encodeURIComponent(collection)}/items/top` : '/items/top';
    const { data, total } = await zget<ZoteroItem[]>(
      env,
      path,
      { q, qmode, itemType, tag, limit, sort: sort ?? 'dateModified', direction: direction ?? 'desc' },
      signal,
    );

    if (data.length === 0) {
      return [
        `No items matched${q ? ` "${q}"` : ''}.`,
        'Try qmode: "everything" to search full text, drop the tag/collection filter, or list tags with zotero_tags.',
      ].join('\n');
    }

    const header =
      total !== null && total > data.length
        ? `Showing ${data.length} of ${total} matching items.`
        : `${data.length} matching item${data.length === 1 ? '' : 's'}.`;

    return [header, '', ...data.map(summaryLine)].join('\n');
  },
};

const getItem: ToolDefinition = {
  name: 'zotero_get_item',
  title: 'Get a Zotero item record',
  annotations: { ...READ_ONLY_HINTS, title: 'Get a Zotero item record' },
  description:
    'Full record for one item by key: creators, year, venue, DOI, abstract, tags, collections and its in-text citation form. ' +
    'Also lists child attachments and notes so you know whether a PDF is held.',
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Zotero item key, e.g. 2TZF3ZAG.' },
      style: {
        type: 'string',
        description: 'CSL style for the citation field, e.g. apa, chicago-author-date. Default apa.',
      },
    },
    required: ['key'],
    additionalProperties: false,
  },
  async run(env, args, signal) {
    const key = requireString(args, 'key');
    const style = styleArg(args, env);

    const response = await zget<ZoteroItem & { citation?: string }>(
      env,
      `/items/${encodeURIComponent(key)}`,
      { include: 'data,citation', style },
      signal,
    );
    const item = response.data;
    const data: ZoteroItemData = item.data;
    if (!data || typeof data.itemType !== 'string') {
      throw new Error(`${key} did not return an item record — child items must be fetched by their parent key`);
    }
    const children = await zget<ZoteroItem[]>(env, `/items/${encodeURIComponent(key)}/children`, {}, signal);

    const collectionKeys = data.collections ?? [];
    let collectionNames: string[] = collectionKeys;
    if (collectionKeys.length > 0) {
      const collections = await zget<ZoteroCollection[]>(env, '/collections', { limit: 100 }, signal);
      const names = new Map(collections.data.map((entry) => [entry.data.key, entry.data.name]));
      collectionNames = collectionKeys.map((collectionKey) => names.get(collectionKey) ?? collectionKey);
    }

    const payload = {
      key: data.key,
      itemType: data.itemType,
      title: data.title ?? null,
      citationKey: data.citationKey ?? null,
      creators: (data.creators ?? []).map(
        (creator) => creator.name ?? [creator.lastName, creator.firstName].filter(Boolean).join(', '),
      ),
      authorYear: authorYear(data),
      date: data.date ?? null,
      venue: venueOf(data),
      volume: data.volume ?? null,
      issue: data.issue ?? null,
      pages: data.pages ?? null,
      publisher: data.publisher ?? null,
      doi: data.DOI ?? null,
      isbn: data.ISBN ?? null,
      url: data.url ?? null,
      language: data.language ?? null,
      abstract: data.abstractNote ?? null,
      tags: (data.tags ?? []).map((tag) => tag.tag),
      collections: collectionNames,
      inTextCitation: typeof item.citation === 'string' ? htmlToText(item.citation) : null,
      attachments: children.data
        .filter((child) => child.data.itemType === 'attachment')
        .map((child) => ({
          key: child.key,
          title: child.data.title ?? null,
          contentType: child.data.contentType ?? null,
          filename: child.data.filename ?? null,
        })),
      noteCount: children.data.filter((child) => child.data.itemType === 'note').length,
    };

    return JSON.stringify(payload, null, 2);
  },
};

const citation: ToolDefinition = {
  name: 'zotero_citation',
  title: 'Render a citation from Zotero',
  annotations: { ...READ_ONLY_HINTS, title: 'Render a citation from Zotero' },
  description:
    'Render formatted bibliography entries and in-text citations for one or more items, from the library records themselves. ' +
    'Use this instead of typing a reference by hand.',
  inputSchema: {
    type: 'object',
    properties: {
      keys: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 25,
        description: 'Zotero item keys to render.',
      },
      style: { type: 'string', description: 'CSL style, e.g. apa, chicago-author-date, mla. Default apa.' },
    },
    required: ['keys'],
    additionalProperties: false,
  },
  async run(env, args, signal) {
    const keys = requireStringArray(args, 'keys', 25);
    const style = styleArg(args, env);

    const rendered: string[] = [];
    const failures: string[] = [];

    for (const key of keys) {
      try {
        const response = await zget<ZoteroItem & { bib?: string; citation?: string }>(
          env,
          `/items/${encodeURIComponent(key)}`,
          { include: 'bib,citation', style },
          signal,
        );
        const record = response.data;
        const bib = typeof record.bib === 'string' ? htmlToText(record.bib) : null;
        const inText = typeof record.citation === 'string' ? htmlToText(record.citation) : null;
        if (!bib) {
          failures.push(`${key}: the record rendered no bibliography entry`);
          continue;
        }
        rendered.push(
          [`${rendered.length + 1}. ${bib}`, inText ? `   in text: ${inText}` : null].filter(Boolean).join('\n'),
        );
      } catch (error) {
        failures.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (rendered.length === 0) {
      throw new Error(`No entries rendered.\n${failures.join('\n')}`);
    }

    const output = [`Style: ${style}`, '', ...rendered];
    if (failures.length > 0) output.push('', 'Failed:', ...failures);
    return output.join('\n');
  },
};

const fulltext: ToolDefinition = {
  name: 'zotero_fulltext',
  title: 'Read indexed full text',
  annotations: { ...READ_ONLY_HINTS, title: 'Read indexed full text' },
  description:
    'Read the Zotero-indexed full text of an attachment (usually the PDF) for an item, or of an attachment key directly. ' +
    'Returns stored text, not a re-parse, and truncates at maxChars with an explicit marker.',
  inputSchema: {
    type: 'object',
    properties: {
      itemKey: { type: 'string', description: 'Top-level item key or attachment key.' },
      maxChars: {
        type: 'integer',
        minimum: 500,
        maximum: 40000,
        description: 'Characters to return. Default 12000.',
      },
    },
    required: ['itemKey'],
    additionalProperties: false,
  },
  async run(env, args, signal) {
    const itemKey = requireString(args, 'itemKey');
    const maxChars = optionalInt(args, 'maxChars', 12000, 500, 40000);

    let attachmentKey = itemKey;
    let title: string | null = null;

    const record = await zget<ZoteroItem>(env, `/items/${encodeURIComponent(itemKey)}`, { include: 'data' }, signal);
    const data: ZoteroItemData = record.data.data;
    if (!data || typeof data.itemType !== 'string') {
      throw new Error(`${itemKey} did not return an item record — pass a top-level item key or an attachment key`);
    }

    if (data.itemType !== 'attachment') {
      title = data.title ?? null;
      const children = await zget<ZoteroItem[]>(env, `/items/${encodeURIComponent(itemKey)}/children`, {}, signal);
      const attachments = children.data.filter((child) => child.data.itemType === 'attachment');
      const pdf = attachments.find((child) => (child.data.contentType ?? '').includes('pdf')) ?? attachments[0];
      if (!pdf) {
        throw new Error(
          `${itemKey} has no child attachment, so there is no text to read. Held PDFs are listed by zotero_get_item.`,
        );
      }
      attachmentKey = pdf.key;
    }

    const full = await zget<{ content?: string; indexedPages?: number; totalPages?: number; indexedChars?: number }>(
      env,
      `/items/${encodeURIComponent(attachmentKey)}/fulltext`,
      {},
      signal,
    );

    const content = full.data.content ?? '';
    if (content.trim() === '') {
      throw new Error(`Zotero has no indexed text for ${attachmentKey}. The file may be a scan or not yet indexed.`);
    }

    const cut = clip(content, maxChars);
    const header = [
      `Text: ${attachmentKey}${title ? ` (${title})` : ''}`,
      full.data.totalPages ? `Pages indexed: ${full.data.indexedPages ?? '?'}/${full.data.totalPages}` : null,
      `Characters available: ${content.length}${cut.truncated ? `, returning the first ${maxChars}` : ''}`,
    ].filter(Boolean);

    return [...header, '', cut.text, cut.truncated ? '\n[...truncated — raise maxChars to read further]' : '']
      .join('\n')
      .trim();
  },
};

const collections: ToolDefinition = {
  name: 'zotero_collections',
  title: 'List Zotero collections',
  annotations: { ...READ_ONLY_HINTS, title: 'List Zotero collections' },
  description: "List the library's collections with their keys and item counts, so a search can be scoped to one.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async run(env, _args, signal) {
    const { data } = await zget<ZoteroCollection[]>(env, '/collections', { limit: 100 }, signal);
    if (data.length === 0) return 'This library has no collections.';

    const names = new Map(data.map((entry) => [entry.data.key, entry.data.name]));
    const lines = data.map((entry) => {
      const parent = entry.data.parentCollection ? names.get(entry.data.parentCollection) : null;
      const count = entry.meta?.numItems;
      return [
        entry.data.key,
        entry.data.name,
        parent ? `sub of ${parent}` : null,
        count === undefined ? null : `${count} items`,
      ]
        .filter(Boolean)
        .join(' | ');
    });

    return [`${data.length} collection${data.length === 1 ? '' : 's'}.`, '', ...lines].join('\n');
  },
};

const tags: ToolDefinition = {
  name: 'zotero_tags',
  title: 'List Zotero tags',
  annotations: { ...READ_ONLY_HINTS, title: 'List Zotero tags' },
  description: 'List library tags with item counts, most-used first. Useful before a tag-filtered search.',
  inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Tags to return. Default 40.' },
    },
    additionalProperties: false,
  },
  async run(env, args, signal) {
    const limit = optionalInt(args, 'limit', 40, 1, 100);
    const { data, total } = await zget<ZoteroTag[]>(env, '/tags', { limit: 100 }, signal);

    if (data.length === 0) return 'This library has no tags.';

    const sorted = [...data].sort((a, b) => (b.meta?.numItems ?? 0) - (a.meta?.numItems ?? 0)).slice(0, limit);
    const lines = sorted.map((entry) => `${entry.tag} | ${entry.meta?.numItems ?? 0} items`);
    const header =
      total !== null && total > 100
        ? `Showing the ${limit} most-used of ${total} tags.`
        : `Showing ${sorted.length} of ${data.length} tags.`;

    return [header, '', ...lines].join('\n');
  },
};

export const TOOLS: ToolDefinition[] = [searchItems, getItem, citation, fulltext, collections, tags];

export function findTool(name: string): ToolDefinition | undefined {
  return TOOLS.find((tool) => tool.name === name);
}

/** Exported for the tool listing: everything a host needs, nothing internal. */
export function toolCatalog(): {
  name: string;
  title: string;
  description: string;
  annotations: ToolAnnotations;
  inputSchema: Record<string, unknown>;
}[] {
  return TOOLS.map(({ name, title, description, annotations, inputSchema }) => ({
    name,
    title,
    description,
    annotations,
    inputSchema,
  }));
}
