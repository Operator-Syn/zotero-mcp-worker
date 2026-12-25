/**
 * Tool definitions and handlers. The twelve read tools only ever GET from
 * Zotero — two of them also store copies in the server's R2 bucket, which
 * changes nothing upstream. The eight write tools never call fetch themselves:
 * every mutation goes through the write client in ./zotero, and every write is
 * read back before it is reported. Every tool resolves its target library once
 * (the optional `library` argument) and passes it explicitly to each client call.
 */

import { MAX_ITEM_KEYS, parseKeyArguments } from './batch';
import type { McpCoreEnv, McpHost, StoredObject } from './env';
import {
  DEFAULT_RENDER_DPI,
  encodeBase64,
  MAX_INLINE_BYTES,
  MAX_INLINE_PDF_BYTES,
  MAX_RENDER_DPI,
  MAX_RENDER_PAGES,
  renderPdfPages,
} from './render';
import { readCopy, tenantNamespace } from './retention';
import { formatSearch, searchLibrary } from './search';
import {
  authorYear,
  clip,
  htmlToText,
  noteHtmlToText,
  venueOf,
  type ZoteroAnnotationItem,
  type ZoteroCollection,
  type ZoteroItem,
  type ZoteroItemData,
  type ZoteroTag,
} from './shape';
import {
  assertWriteAllowed,
  createCollection,
  createItems,
  destroyCollection,
  destroyItems,
  generateWriteToken,
  implicitLibrary,
  isValidWriteToken,
  type LibraryInfo,
  type LibraryTarget,
  listLibraries,
  mapLimit,
  READ_CONCURRENCY,
  resolveTarget,
  restoreItems,
  singleTenantAccess,
  trashItems,
  updateCollection,
  updateItems,
  type WriteOutcome,
  writesEnabled,
  type ZoteroAccess,
  type ZoteroCredential,
  zget,
  zgetFile,
} from './zotero';

/** One block of a tool's content: text the model reads, or an image it sees. */
export type ToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } }
  | { type: 'resource_link'; uri: string; name: string; mimeType: string; size: number };

/**
 * A tool answers with text by default. A tool that shows the model something it
 * cannot read as text (a rendered page) returns content blocks instead, so the
 * choice stays explicit at each call site.
 */
export type ToolResult = string | ToolContentBlock[];

/** The prose of a tool answer, for callers that only want the text. */
export function asText(result: ToolResult): string {
  if (typeof result === 'string') return result;
  return result
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

export interface ToolDefinition<A extends ToolAnnotations = ToolAnnotations> {
  name: string;
  title: string;
  description: string;
  annotations: A;
  inputSchema: Record<string, unknown>;
  run(
    env: McpCoreEnv,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    access?: ZoteroAccess,
    host?: McpHost,
  ): Promise<ToolResult>;
}

/**
 * Every tool here is a bounded read of one library, so the same hints hold for
 * all ten: nothing is written, repeated calls return the same answer, and the
 * data set is closed (a fixed group library, not an open-ended world).
 */
export const READ_ONLY_HINTS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export type ReadToolAnnotations = Readonly<typeof READ_ONLY_HINTS> & { title: string };

/**
 * The two tools that copy a Zotero file into this Worker's own R2 bucket. They
 * change nothing in Zotero, but they do write to the server's storage, so the
 * honest hint is `readOnlyHint: false`: a host that reads "read-only" as "no
 * confirmation needed" must not be told that a write is a read. Nothing is
 * destroyed and the same request lands on the same object, hence the rest.
 */
export const COPY_HINTS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export type CopyToolAnnotations = Readonly<typeof COPY_HINTS> & { title: string };

/** Write tools state their own hints; `readOnlyHint` is pinned to false so a write cannot pass as a read. */
export interface WriteToolAnnotations {
  readonly title: string;
  readonly readOnlyHint: false;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: false;
}

export type ToolAnnotations = ReadToolAnnotations | WriteToolAnnotations;

function writeHints(title: string, destructive: boolean, idempotent: boolean): WriteToolAnnotations {
  return {
    title,
    readOnlyHint: false,
    destructiveHint: destructive,
    idempotentHint: idempotent,
    openWorldHint: false,
  };
}

const LIBRARY_SCHEMA = {
  type: 'string',
  description:
    "Which library to use. Omitted uses the deployment default; 'user' or 'me' selects your own library; " +
    'a numeric id or a group name selects that group — call zotero_libraries to see the choices.',
} as const;

const DEFAULT_STYLE = 'apa';
const MAX_LIMIT = 50;
/** The largest `start` offset a search accepts. */
const MAX_START = 1_000_000;

// ---------------------------------------------------------------------------
// Argument helpers — a bad argument must fail with a message the model can act
// on, not with a 500.
// ---------------------------------------------------------------------------

/** A Zotero key by any of the names a model might reach for: the key matters, not its label. */
const KEY_SYNONYMS = ['key', 'itemKey', 'attachmentKey', 'noteKey'] as const;

/**
 * Read a key argument under its own name or any synonym. Every tool here takes
 * exactly one Zotero key, but the schemas name it after what it addresses
 * (`itemKey`, `attachmentKey`, `noteKey`), and a caller that has just used one
 * tool reaches for that name in the next — which cost a round trip per mistake
 * in live testing. Accepting the synonyms removes the trap without changing
 * what each schema advertises.
 */
function requireKey(args: Record<string, unknown>, preferred: string): string {
  for (const name of [preferred, ...KEY_SYNONYMS]) {
    const value = args[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  throw new Error(
    `"${preferred}" is required and must be a non-empty string (${KEY_SYNONYMS.join(', ')} are accepted as synonyms)`,
  );
}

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

/** A true/false argument: absent means false, and anything that is not a boolean is refused rather than guessed at. */
function optionalFlag(args: Record<string, unknown>, name: string): boolean {
  const value = args[name];
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw new Error(`"${name}" must be true or false`);
  return value;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_WRITE_BATCH = 50;

/** Keys for a write: non-empty strings, 1..50, no duplicates (a repeat would act on the same object twice). */
function requireKeys(args: Record<string, unknown>, name: string): string[] {
  const keys = requireStringArray(args, name, MAX_WRITE_BATCH);
  if (new Set(keys).size !== keys.length) throw new Error(`"${name}" must not contain duplicate keys`);
  return keys;
}

function requireObjectArray(args: Record<string, unknown>, name: string, max: number): Record<string, unknown>[] {
  const value = args[name];
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`"${name}" is required and must be a non-empty array of objects`);
  }
  if (value.length > max) throw new Error(`"${name}" accepts at most ${max} objects per call (got ${value.length})`);
  return value.map((entry, index) => {
    if (!isPlainObject(entry)) throw new Error(`"${name}[${index}]" must be an object`);
    return entry;
  });
}

function optionalArrayField(entry: Record<string, unknown>, where: string, field: string): void {
  const value = entry[field];
  if (value !== undefined && !Array.isArray(value)) throw new Error(`"${where}.${field}" must be an array`);
}

/** Normalise one create draft: `fields` (if given) is merged in flat, then shape-checked. */
function parseDraft(entry: Record<string, unknown>, index: number): Record<string, unknown> {
  const where = `items[${index}]`;
  const { fields, ...rest } = entry;
  if (fields !== undefined && !isPlainObject(fields)) throw new Error(`"${where}.fields" must be an object`);
  const draft: Record<string, unknown> = { ...(fields ?? {}), ...rest };
  if (typeof draft.itemType !== 'string' || draft.itemType.trim() === '') {
    throw new Error(`"${where}.itemType" is required and must be a non-empty string, e.g. journalArticle`);
  }
  draft.itemType = draft.itemType.trim();
  for (const field of ['creators', 'tags', 'collections']) optionalArrayField(draft, where, field);
  if (Array.isArray(draft.collections) && draft.collections.some((c) => typeof c !== 'string' || c === '')) {
    throw new Error(`"${where}.collections" must contain only collection keys (non-empty strings)`);
  }
  return draft;
}

interface ItemUpdate {
  key: string;
  fields: Record<string, unknown>;
  version?: number;
}

function parseUpdates(args: Record<string, unknown>): ItemUpdate[] {
  const entries = requireObjectArray(args, 'items', MAX_WRITE_BATCH);
  const updates = entries.map((entry, index): ItemUpdate => {
    const where = `items[${index}]`;
    if (typeof entry.key !== 'string' || entry.key.trim() === '') {
      throw new Error(`"${where}.key" is required and must be a non-empty string`);
    }
    if (!isPlainObject(entry.fields) || Object.keys(entry.fields).length === 0) {
      throw new Error(`"${where}.fields" is required and must be a non-empty object of fields to set`);
    }
    const update: ItemUpdate = { key: entry.key.trim(), fields: entry.fields };
    if (entry.version !== undefined && entry.version !== null) {
      if (typeof entry.version !== 'number' || !Number.isInteger(entry.version) || entry.version < 0) {
        throw new Error(`"${where}.version" must be a non-negative integer when given`);
      }
      update.version = entry.version;
    }
    return update;
  });
  if (new Set(updates.map((u) => u.key)).size !== updates.length) {
    throw new Error('"items" must not contain the same key twice');
  }
  return updates;
}

// ---------------------------------------------------------------------------
// Write helpers: the kill switch, read-back verification and result text.
// ---------------------------------------------------------------------------

function assertWritesEnabled(env: McpCoreEnv): void {
  if (!writesEnabled(env)) {
    throw new Error(
      'Writes are disabled on this deployment (ZOTERO_WRITE_ENABLED=false). This tool made no request; use the read tools only.',
    );
  }
}

/**
 * A write's target library, refused unless this credential may write it. The
 * target is resolved first (a tenant resolves it from its key's reach, never a
 * deployment default), then the key's grant for that one library is checked,
 * so the refusal costs no request at all: not even the version read an update
 * needs.
 */
async function resolveWriteTarget(
  env: McpCoreEnv,
  credential: ZoteroAccess,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<LibraryTarget> {
  const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
  assertWriteAllowed(credential, library);
  return library;
}

/** The rule a caller's `write_token` must satisfy, stated once for the refusal and the schema. */
const WRITE_TOKEN_RULE = 'exactly 32 hexadecimal characters (16 bytes)';

/**
 * A create's idempotency token: the caller's, validated, or a fresh random one
 * for this call. Generated per call rather than derived from the draft, so two
 * intentional creates of identical fields do not collide.
 */
function createToken(args: Record<string, unknown>): string {
  const value = args.write_token;
  if (value === undefined) return generateWriteToken();
  if (!isValidWriteToken(value)) {
    throw new Error(
      `"write_token" must be ${WRITE_TOKEN_RULE}. Send the same token when retrying this create, or omit it and the server generates one for this call.`,
    );
  }
  return value;
}

const isEmptyValue = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === '' ||
  value === false ||
  value === 0 ||
  (Array.isArray(value) && value.length === 0);

/**
 * Does `actual` hold what we asked for? Objects match as subsets (Zotero adds
 * fields), arrays match element-wise regardless of order, scalars compare as
 * strings (Zotero stores every field as text), and "empty" values are
 * interchangeable because Zotero omits cleared fields.
 */
function holds(actual: unknown, expected: unknown): boolean {
  if (isEmptyValue(expected)) return isEmptyValue(actual);
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((e) => actual.some((a) => holds(a, e)))
    );
  }
  if (isPlainObject(expected)) {
    return isPlainObject(actual) && Object.entries(expected).every(([k, v]) => holds(actual[k], v));
  }
  return actual !== undefined && actual !== null && String(actual) === String(expected);
}

type ObjectData = Record<string, unknown>;

/** ONE read-back request for up to 50 objects, trashed ones included. Keyed by object key. */
async function readBack(
  credential: ZoteroCredential,
  library: LibraryTarget,
  kind: 'items' | 'collections',
  keys: string[],
  signal?: AbortSignal,
): Promise<Map<string, ObjectData>> {
  const idParam = kind === 'items' ? 'itemKey' : 'collectionKey';
  const { data } = await zget<{ key: string; data?: ObjectData }[]>(
    credential,
    library,
    `/${kind}`,
    { [idParam]: keys.join(','), includeTrashed: 1, limit: MAX_WRITE_BATCH },
    signal,
  );
  return new Map(data.map((entry) => [entry.key, entry.data ?? {}]));
}

interface Verified {
  ok: string[];
  failures: string[];
}

/**
 * Read back every object the write call reported as done. `check` returns a
 * problem description, or null when the object is as intended. A read-back
 * that cannot be completed is a failure too: unverified is not done.
 */
async function verifyWrites(
  credential: ZoteroCredential,
  library: LibraryTarget,
  kind: 'items' | 'collections',
  keys: string[],
  check: (key: string, data: ObjectData | undefined) => string | null,
  signal?: AbortSignal,
): Promise<Verified> {
  const result: Verified = { ok: [], failures: [] };
  if (keys.length === 0) return result;
  let found: Map<string, ObjectData>;
  try {
    found = await readBack(credential, library, kind, keys, signal);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const key of keys) result.failures.push(`${key}: write returned success but the read-back failed (${reason})`);
    return result;
  }
  for (const key of keys) {
    const problem = check(key, found.get(key));
    if (problem === null) result.ok.push(key);
    else result.failures.push(`${key}: ${problem}`);
  }
  return result;
}

function outcomeFailures(outcome: WriteOutcome): string[] {
  return outcome.failed.map((f) => `${f.key}: ${f.status} ${f.message}`);
}

/** Summary line, then one line per success/failure. Any failure makes the call an error (isError) with the same text. */
function report(label: string, okLines: string[], failures: string[]): string {
  const text = [
    `${label}: ${okLines.length} succeeded, ${failures.length} failed.`,
    ...okLines,
    ...failures.map((line) => `FAILED ${line}`),
  ].join('\n');
  if (failures.length > 0) throw new Error(text);
  return text;
}

function styleArg(args: Record<string, unknown>, env: McpCoreEnv): string {
  return optionalString(args, 'style') ?? env.DEFAULT_STYLE ?? DEFAULT_STYLE;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const searchItems: ToolDefinition<ReadToolAnnotations> = {
  name: 'zotero_search',
  title: 'Search the Zotero library',
  annotations: { ...READ_ONLY_HINTS, title: 'Search the Zotero library' },
  description:
    'Search the Zotero library and return one line per matching item (key, author year, title, item type). ' +
    'Search runs over titles, creators and years by default; set qmode to "everything" to include full text. ' +
    'Returns at most `limit` items and always says how many matched in total; when more remain it gives the `start` ' +
    'offset of the next page. Use the key with zotero_get_item, zotero_citation or zotero_fulltext. ' +
    'The `tag` filter matches a tag on the item itself or on one of its notes, attachments or annotations (as ' +
    'zotero_tags counts it) and lists the item it belongs to. hasNotes: true keeps only items that have a child note, ' +
    'hasAnnotations: true only items with PDF annotations; both scan the library by itemType in bounded pages rather ' +
    'than one request per item, and say so when a scan was cut short.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      q: { type: 'string', description: 'Search terms. Omit to list the most recently modified items.' },
      qmode: {
        type: 'string',
        enum: ['titleCreatorYear', 'everything'],
        description:
          'titleCreatorYear (default) matches title, creators and year; everything also matches full text and other fields.',
      },
      itemType: {
        type: 'string',
        description:
          'Restrict to one Zotero item type, e.g. journalArticle, conferencePaper, book. "book || thesis" allows ' +
          'either and "-attachment" excludes a type.',
      },
      tag: {
        type: 'string',
        description:
          'Restrict to items carrying this exact tag, on the item itself or on one of its child notes, attachments or ' +
          'annotations. The item is listed, not the child. Zotero syntax applies: "a || b" is either tag, and a leading ' +
          '- ("-draft") means items without the tag, judged on the own tags of top-level items only; "\\-x" is a tag ' +
          'that really starts with a hyphen.',
      },
      collection: { type: 'string', description: 'Restrict to a collection key (see zotero_collections).' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_LIMIT,
        description: `Items to return, 1-${MAX_LIMIT}. Default 15.`,
      },
      start: {
        type: 'integer',
        minimum: 0,
        maximum: MAX_START,
        description:
          "Offset of the first result, as Zotero's own start parameter. Default 0. A result that has more to show " +
          'gives the next offset; pass it here.',
      },
      hasNotes: {
        type: 'boolean',
        description: 'true keeps only items that have at least one child note. false or omitted does not filter.',
      },
      hasAnnotations: {
        type: 'boolean',
        description:
          'true keeps only items whose PDF attachments carry at least one annotation. false or omitted does not filter.',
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
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
    const query = {
      q: optionalString(args, 'q'),
      qmode: optionalEnum(args, 'qmode', ['titleCreatorYear', 'everything'] as const),
      itemType: optionalString(args, 'itemType'),
      tag: optionalString(args, 'tag'),
      collection: optionalString(args, 'collection'),
      limit: optionalInt(args, 'limit', 15, 1, MAX_LIMIT),
      start: optionalInt(args, 'start', 0, 0, MAX_START),
      hasNotes: optionalFlag(args, 'hasNotes'),
      hasAnnotations: optionalFlag(args, 'hasAnnotations'),
      sort:
        optionalEnum(args, 'sort', ['dateAdded', 'dateModified', 'title', 'creator', 'date'] as const) ??
        'dateModified',
      direction: optionalEnum(args, 'direction', ['asc', 'desc'] as const) ?? 'desc',
    };

    const outcome = await searchLibrary(credential, library, query, signal);
    return formatSearch(
      outcome,
      query,
      'Try qmode: "everything" to search full text, drop the tag/collection filter, or list tags with zotero_tags.',
    );
  },
};

const getItem: ToolDefinition<ReadToolAnnotations> = {
  name: 'zotero_get_item',
  title: 'Get a Zotero item record',
  annotations: { ...READ_ONLY_HINTS, title: 'Get a Zotero item record' },
  description:
    'Full record for one item by key: creators, year, venue, DOI, abstract, tags, collections and its in-text citation form. ' +
    'Also lists child attachments and notes so you know whether a PDF is held.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      key: { type: 'string', description: 'Zotero item key, e.g. 2TZF3ZAG.' },
      style: {
        type: 'string',
        description: 'CSL style for the citation field, e.g. apa, chicago-author-date. Default apa.',
      },
    },
    required: ['key'],
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
    const key = requireKey(args, 'key');
    const style = styleArg(args, env);

    const response = await zget<ZoteroItem & { citation?: string }>(
      credential,
      library,
      `/items/${encodeURIComponent(key)}`,
      { include: 'data,citation', style },
      signal,
    );
    const item = response.data;
    const data: ZoteroItemData = item.data;
    if (!data || typeof data.itemType !== 'string') {
      throw new Error(`${key} did not return an item record — child items must be fetched by their parent key`);
    }
    const children = await zget<ZoteroItem[]>(
      credential,
      library,
      `/items/${encodeURIComponent(key)}/children`,
      {},
      signal,
    );

    const collectionKeys = data.collections ?? [];
    let collectionNames: string[] = collectionKeys;
    if (collectionKeys.length > 0) {
      const collections = await zget<ZoteroCollection[]>(credential, library, '/collections', { limit: 100 }, signal);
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

const citation: ToolDefinition<ReadToolAnnotations> = {
  name: 'zotero_citation',
  title: 'Render a citation from Zotero',
  annotations: { ...READ_ONLY_HINTS, title: 'Render a citation from Zotero' },
  description:
    'Render formatted bibliography entries and in-text citations for one or more items, from the library records themselves. ' +
    'Use this instead of typing a reference by hand.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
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
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
    const keys = requireStringArray(args, 'keys', 25);
    const style = styleArg(args, env);

    const rendered: string[] = [];
    const failures: string[] = [];

    for (const key of keys) {
      try {
        const response = await zget<ZoteroItem & { bib?: string; citation?: string }>(
          credential,
          library,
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

/** Long enough for a whole paper in one answer; the ceiling guards only pathological documents. */
const MAX_FULLTEXT_CHARS = 200_000;

const fulltext: ToolDefinition<ReadToolAnnotations> = {
  name: 'zotero_fulltext',
  title: 'Read indexed full text',
  annotations: { ...READ_ONLY_HINTS, title: 'Read indexed full text' },
  description:
    'Read the Zotero-indexed full text of an attachment (usually the PDF) for an item, or of an attachment key directly. ' +
    'Returns stored text, not a re-parse. By default it returns the ENTIRE text; pass maxChars only to take a window, ' +
    'and offset to choose where that window starts. A very long document (over 200,000 characters) ends with the offset ' +
    'that continues it.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      itemKey: { type: 'string', description: 'Top-level item key or attachment key.' },
      maxChars: {
        type: 'integer',
        minimum: 500,
        maximum: 200000,
        description:
          'Optional. Omit it to read the whole text; set it only to take a shorter window from `offset`. 200000 at most.',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        description:
          'Character to start at. Default 0. A truncated answer states the offset that continues it, so an indexed paper can be read in chunks.',
      },
    },
    required: ['itemKey'],
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
    const itemKey = requireKey(args, 'itemKey');
    const maxChars = optionalInt(args, 'maxChars', MAX_FULLTEXT_CHARS, 500, MAX_FULLTEXT_CHARS);

    let attachmentKey = itemKey;
    let title: string | null = null;

    const record = await zget<ZoteroItem>(
      credential,
      library,
      `/items/${encodeURIComponent(itemKey)}`,
      { include: 'data' },
      signal,
    );
    const data: ZoteroItemData = record.data.data;
    if (!data || typeof data.itemType !== 'string') {
      throw new Error(`${itemKey} did not return an item record — pass a top-level item key or an attachment key`);
    }

    if (data.itemType !== 'attachment') {
      title = data.title ?? null;
      const children = await zget<ZoteroItem[]>(
        credential,
        library,
        `/items/${encodeURIComponent(itemKey)}/children`,
        {},
        signal,
      );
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
      credential,
      library,
      `/items/${encodeURIComponent(attachmentKey)}/fulltext`,
      {},
      signal,
    );

    const content = full.data.content ?? '';
    if (content.trim() === '') {
      throw new Error(`Zotero has no indexed text for ${attachmentKey}. The file may be a scan or not yet indexed.`);
    }

    const offset = optionalInt(args, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    if (offset >= content.length) {
      throw new Error(
        `"offset" ${offset} is past the end: ${attachmentKey} holds ${content.length} indexed characters. ` +
          'Omit offset to start at the beginning.',
      );
    }

    const cut = clip(content.slice(offset), maxChars);
    const next = offset + cut.text.length;
    const header = [
      `Text: ${attachmentKey}${title ? ` (${title})` : ''}`,
      full.data.totalPages ? `Pages indexed: ${full.data.indexedPages ?? '?'}/${full.data.totalPages}` : null,
      `Characters available: ${content.length}`,
      offset > 0 ? `Reading from character ${offset}` : null,
      cut.truncated ? `Returning ${cut.text.length} characters` : null,
    ].filter(Boolean);

    return [
      ...header,
      '',
      cut.text,
      cut.truncated ? `\n[...truncated at character ${next} — call again with offset: ${next}]` : '',
    ]
      .join('\n')
      .trim();
  },
};

const collections: ToolDefinition<ReadToolAnnotations> = {
  name: 'zotero_collections',
  title: 'List Zotero collections',
  annotations: { ...READ_ONLY_HINTS, title: 'List Zotero collections' },
  description: "List the library's collections with their keys and item counts, so a search can be scoped to one.",
  inputSchema: { type: 'object', properties: { library: LIBRARY_SCHEMA }, additionalProperties: false },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
    const { data } = await zget<ZoteroCollection[]>(credential, library, '/collections', { limit: 100 }, signal);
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

const tags: ToolDefinition<ReadToolAnnotations> = {
  name: 'zotero_tags',
  title: 'List Zotero tags',
  annotations: { ...READ_ONLY_HINTS, title: 'List Zotero tags' },
  description: 'List library tags with item counts, most-used first. Useful before a tag-filtered search.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Tags to return. Default 40.' },
    },
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
    const limit = optionalInt(args, 'limit', 40, 1, 100);
    const { data, total } = await zget<ZoteroTag[]>(credential, library, '/tags', { limit: 100 }, signal);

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

/** One line per library: type, id, name, the key's permissions, and a marker on the implicit target. */
function libraryLine(info: LibraryInfo, fallback: LibraryTarget | undefined): string {
  const { permissions } = info;
  const access = permissions.library ? (permissions.write ? 'read/write' : 'read-only') : 'no access';
  const isDefault = fallback !== undefined && info.type === fallback.type && info.id === fallback.id;
  return [info.type, info.id, info.name ? `"${info.name}"` : '(unnamed)', access, isDefault ? '[default]' : null]
    .filter(Boolean)
    .join(' | ');
}

const libraries: ToolDefinition<ReadToolAnnotations> = {
  name: 'zotero_libraries',
  title: 'List reachable Zotero libraries',
  annotations: { ...READ_ONLY_HINTS, title: 'List reachable Zotero libraries' },
  description:
    "List every library this server's Zotero key can reach: your own library first, then each group, with the key's " +
    'permissions (read-only or read/write) and the deployment default marked. Pass a library id or name from this ' +
    'list as the `library` argument of any other tool; a numeric id is the only unambiguous way to name a group.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async run(env, _args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    const [all, fallback] = await Promise.all([
      listLibraries(credential, signal),
      implicitLibrary(env, credential, signal),
    ]);
    const lines = [
      `${all.length} librar${all.length === 1 ? 'y' : 'ies'}.`,
      '',
      ...all.map((l) => libraryLine(l, fallback)),
    ];
    if (fallback === undefined) {
      lines.push(
        '',
        'No default library: the Zotero key does not grant access to the account’s own library, so every other tool call must name a `library` explicitly.',
      );
    }
    return lines.join('\n');
  },
};

// ---------------------------------------------------------------------------
// Item detail reads: children, notes and PDF annotations. Each one takes a key
// and never writes; the empty answers are stated in words because "nothing
// there" is a result, not a failed call.
// ---------------------------------------------------------------------------

/** One key's outcome in a batched read: the text it produced, or why it failed. */
interface KeyOutcome {
  key: string;
  text?: string;
  failure?: string;
}

/** Upper bounds on a batched answer: per key, and in all. Keys past the total are named, never silently cut. */
const BATCH_BLOCK_CHARS = 8_000;
const BATCH_OUTPUT_CHARS = 24_000;

/**
 * Read each key at the read concurrency, keeping a failure beside the successes instead of discarding them. Only an
 * abort ends the batch early: a client that went away is not a per-key failure.
 */
async function readEach(
  keys: string[],
  signal: AbortSignal | undefined,
  read: (key: string) => Promise<string>,
): Promise<KeyOutcome[]> {
  return mapLimit(keys, READ_CONCURRENCY, async (key): Promise<KeyOutcome> => {
    try {
      return { key, text: await read(key) };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { key, failure: error instanceof Error ? error.message : String(error) };
    }
  });
}

/** Cut a block at a line boundary inside the per-key bound, saying how much was left. */
function clipBlock(text: string): string {
  if (text.length <= BATCH_BLOCK_CHARS) return text;
  const lines = text.split('\n');
  const kept: string[] = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length + 1 > BATCH_BLOCK_CHARS) break;
    kept.push(line);
    size += line.length + 1;
  }
  const dropped = lines.length - kept.length;
  return [
    ...kept,
    `… [${dropped} more ${dropped === 1 ? 'line' : 'lines'} for this key not shown; ask for this key on its own]`,
  ].join('\n');
}

/**
 * The answer to a batched read: a count line, one block per key in the order given, then the keys left out for size.
 * It is an error only when every key failed, and then it still carries each key's reason. Failures are short and the
 * per-key blocks bounded, so what is dropped is whole blocks from the tail, named so a caller can ask for them again.
 */
function batchReport(noun: string, outcomes: KeyOutcome[], repeats: number): string {
  const failed = outcomes.filter((outcome) => outcome.failure !== undefined).length;
  const listed = outcomes.length - failed;
  const head = [
    `${outcomes.length} ${noun}${outcomes.length === 1 ? '' : 's'} asked about: ${listed} listed, ${failed} failed.`,
  ];
  if (repeats > 0) head.push(`${repeats} repeated ${repeats === 1 ? 'key' : 'keys'} ignored.`);

  const blocks = outcomes.map((outcome) =>
    outcome.failure !== undefined
      ? `== ${outcome.key} == FAILED: ${outcome.failure}`
      : `== ${outcome.key} ==\n${clipBlock(outcome.text ?? '')}`,
  );
  const shown: string[] = [];
  const left: string[] = [];
  let size = head.join('\n').length;
  for (const [index, block] of blocks.entries()) {
    if (left.length === 0 && size + block.length + 2 <= BATCH_OUTPUT_CHARS) {
      shown.push(block);
      size += block.length + 2;
    } else {
      left.push((outcomes[index] as KeyOutcome).key);
    }
  }
  const tail =
    left.length === 0
      ? []
      : [
          `Left out to stay within the output size: ${left.join(', ')}. They were read but not shown; call again with just those keys.`,
        ];

  const text = [...head, '', ...shown, ...(tail.length > 0 ? ['', ...tail] : [])]
    .join('\n\n')
    .replace(/\n\n\n+/g, '\n\n');
  if (listed === 0) throw new Error(text);
  return text;
}

const listChildren: ToolDefinition<ReadToolAnnotations> = {
  name: 'zotero_list_children',
  title: "List an item's attachments and notes",
  annotations: { ...READ_ONLY_HINTS, title: "List an item's attachments and notes" },
  description:
    'List the child items of one item by key. An attachment is reported as key, filename, contentType and linkMode; ' +
    'a note as key plus the first 200 characters of plain text. Says plainly when the item has no children, and when ' +
    'it has children but no attachments, so "no PDF is held" never comes back as an empty answer. ' +
    `Pass \`itemKey\` for one item, or \`itemKeys\` for up to ${MAX_ITEM_KEYS} items in one call (not both): the answer ` +
    'has one block per key, a key that fails is reported beside the ones that worked, and any block left out for size ' +
    'is named.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      itemKey: { type: 'string', description: 'Parent item key, e.g. XAAY76XG.' },
      itemKeys: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: MAX_ITEM_KEYS,
        description: `Parent item keys, 1-${MAX_ITEM_KEYS}, instead of itemKey. Repeats are fetched once.`,
      },
    },
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
    const parsed = parseKeyArguments(args, 'itemKey');
    if (!parsed.ok) throw new Error(parsed.message);

    const one = (itemKey: string) => childrenOf(credential, library, itemKey, signal);
    if (!parsed.batched) return one(parsed.keys[0] as string);
    return batchReport('item', await readEach(parsed.keys, signal, one), parsed.duplicates);
  },
};

async function childrenOf(
  credential: ZoteroAccess | McpCoreEnv,
  library: LibraryTarget,
  itemKey: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const { data } = await zget<ZoteroItem[]>(
    credential,
    library,
    `/items/${encodeURIComponent(itemKey)}/children`,
    {},
    signal,
  );

  if (data.length === 0) {
    return `${itemKey} has no child items. No attachments exist and no notes are attached.`;
  }

  const attachments = data.filter((child) => child.data.itemType === 'attachment');
  const notes = data.filter((child) => child.data.itemType === 'note');
  const other = data.length - attachments.length - notes.length;

  const counts = [
    `${attachments.length} attachment${attachments.length === 1 ? '' : 's'}`,
    `${notes.length} note${notes.length === 1 ? '' : 's'}`,
  ];
  if (other > 0) counts.push(`${other} other child item${other === 1 ? '' : 's'}`);
  const header = [
    `${itemKey} has ${data.length} child item${data.length === 1 ? '' : 's'}: ${counts.join(', ')}.`,
    attachments.length === 0 ? 'No attachments exist — no PDF or file is held for this item.' : null,
  ]
    .filter(Boolean)
    .join(' ');

  const lines = [
    ...attachments.map((child) => {
      const childData = child.data;
      return [
        child.key,
        'attachment',
        childData.filename ?? childData.title ?? '(no filename)',
        childData.contentType ?? '(unknown type)',
        childData.linkMode ?? '(unknown link mode)',
      ].join(' | ');
    }),
    ...notes.map((child) => {
      const plain = noteHtmlToText(child.data.note ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      if (plain === '') return [child.key, 'note', '(no text)'].join(' | ');
      const cut = clip(plain, 200);
      return [child.key, 'note', cut.truncated ? `${cut.text}… [truncated]` : cut.text].join(' | ');
    }),
  ];

  return lines.length === 0 ? header : [header, '', ...lines].join('\n');
}

const getNote: ToolDefinition<ReadToolAnnotations> = {
  name: 'zotero_get_note',
  title: 'Read a Zotero note',
  annotations: { ...READ_ONLY_HINTS, title: 'Read a Zotero note' },
  description:
    "Read one note's full text from the HTML Zotero stores. format 'text' (the default) resolves markup and entities " +
    "into readable plain text; format 'html' returns the stored HTML unmodified. Pass a note key — " +
    'zotero_list_children reports the note keys of an item.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      noteKey: { type: 'string', description: 'Key of a note item (itemType note).' },
      format: { type: 'string', enum: ['text', 'html'], description: "Output format: 'text' (default) or 'html'." },
    },
    required: ['noteKey'],
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
    const noteKey = requireKey(args, 'noteKey');
    const format = optionalEnum(args, 'format', ['text', 'html'] as const) ?? 'text';

    const record = await zget<ZoteroItem>(
      credential,
      library,
      `/items/${encodeURIComponent(noteKey)}`,
      { include: 'data' },
      signal,
    );
    const data: ZoteroItemData = record.data.data;
    if (!data || typeof data.itemType !== 'string') {
      throw new Error(`${noteKey} did not return an item record — pass a note key from zotero_list_children`);
    }
    if (data.itemType !== 'note') {
      throw new Error(
        `${noteKey} is a ${data.itemType}, not a note. Call zotero_list_children with the parent item key to find its ` +
          'note keys, then pass a key of itemType "note".',
      );
    }

    const html = data.note ?? '';
    if (html.trim() === '') return `${noteKey} is an empty note — Zotero stores no note content for it.`;
    if (format === 'html') return html;

    const text = noteHtmlToText(html);
    return text === ''
      ? `${noteKey} has no plain text (it may hold only an image or an embed); request format: "html" to read the stored markup.`
      : text;
  },
};

/** pageIndex out of annotationPosition's JSON string, or null when absent or not that shape. */
function annotationPageIndex(position: string | undefined): number | null {
  if (!position) return null;
  try {
    const parsed = JSON.parse(position) as { pageIndex?: unknown };
    return typeof parsed.pageIndex === 'number' && Number.isFinite(parsed.pageIndex) ? parsed.pageIndex : null;
  } catch {
    // A position in another shape does not fail the listing: the quote and the
    // page label still say where the annotation is.
    return null;
  }
}

const getAnnotations: ToolDefinition<ReadToolAnnotations> = {
  name: 'zotero_get_annotations',
  title: "Read a PDF attachment's annotations",
  annotations: { ...READ_ONLY_HINTS, title: "Read a PDF attachment's annotations" },
  description:
    'List the annotations on a PDF attachment: one line per annotation with type, colour, page label, pageIndex, ' +
    'quoted text and comment. Long quotes are clipped with an explicit marker. If the key is not an attachment, or ' +
    'the attachment carries no annotations, the answer says so in words. ' +
    `Pass \`attachmentKey\` for one attachment, or \`attachmentKeys\` for up to ${MAX_ITEM_KEYS} in one call (not both): ` +
    'the answer has one block per key, a key that fails is reported beside the ones that worked, and any block left ' +
    'out for size is named.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      attachmentKey: { type: 'string', description: 'Key of the PDF attachment item (itemType attachment).' },
      attachmentKeys: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: MAX_ITEM_KEYS,
        description: `Keys of PDF attachment items, 1-${MAX_ITEM_KEYS}, instead of attachmentKey. Repeats are fetched once.`,
      },
    },
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
    const parsed = parseKeyArguments(args, 'attachmentKey');
    if (!parsed.ok) throw new Error(parsed.message);

    const one = (attachmentKey: string) => annotationsOf(credential, library, attachmentKey, signal);
    if (!parsed.batched) return one(parsed.keys[0] as string);
    return batchReport('attachment', await readEach(parsed.keys, signal, one), parsed.duplicates);
  },
};

async function annotationsOf(
  credential: ZoteroAccess | McpCoreEnv,
  library: LibraryTarget,
  attachmentKey: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const record = await zget<ZoteroItem>(
    credential,
    library,
    `/items/${encodeURIComponent(attachmentKey)}`,
    { include: 'data' },
    signal,
  );
  const data: ZoteroItemData = record.data.data;
  if (!data || typeof data.itemType !== 'string') {
    throw new Error(
      `${attachmentKey} did not return an item record — pass an attachment key from zotero_list_children`,
    );
  }
  if (data.itemType !== 'attachment') {
    throw new Error(
      `${attachmentKey} is a ${data.itemType}, not an attachment — annotations belong to the PDF attachment. ` +
        `Call zotero_list_children with ${attachmentKey} to find its attachment key, then pass that here.`,
    );
  }

  const { data: annotations } = await zget<ZoteroAnnotationItem[]>(
    credential,
    library,
    `/items/${encodeURIComponent(attachmentKey)}/children`,
    { itemType: 'annotation' },
    signal,
  );

  const name = data.filename ?? data.title;
  if (annotations.length === 0) {
    return `${attachmentKey}${name ? ` (${name})` : ''} has no annotations — the PDF is held, but nothing is highlighted or commented.`;
  }

  const lines = annotations.map((annotation) => {
    const annotationData = annotation.data;
    const pageIndex = annotationPageIndex(annotationData.annotationPosition);
    const quote = clip(annotationData.annotationText?.trim() ?? '', 300);
    const comment = clip(annotationData.annotationComment?.trim() ?? '', 300);
    return [
      annotation.key,
      annotationData.annotationType ?? 'annotation',
      annotationData.annotationColor ?? 'no color',
      annotationData.annotationPageLabel ? `p. ${annotationData.annotationPageLabel}` : '(no page label)',
      pageIndex === null ? null : `pageIndex ${pageIndex}`,
      quote.text === '' ? '(no quoted text)' : `"${quote.text}${quote.truncated ? '… [truncated]' : ''}"`,
      comment.text === '' ? null : `comment: ${comment.text}${comment.truncated ? '… [truncated]' : ''}`,
    ]
      .filter(Boolean)
      .join(' | ');
  });

  const header = `${annotations.length} annotation${annotations.length === 1 ? '' : 's'} on ${attachmentKey}${name ? ` (${name})` : ''}.`;
  return [header, '', ...lines].join('\n');
}

// ---------------------------------------------------------------------------
// PDF storage. The download itself is a GET through the read client; the only
// write is an object in the server's own R2 bucket, so nothing in Zotero moves.
// ---------------------------------------------------------------------------

/** One path segment of a filename: no separators, no control characters, bounded. */
function objectFilename(filename: string | null | undefined, fallback: string): string {
  const base = (filename ?? '').split(/[\\/]/).pop() ?? '';
  const printable = Array.from(base, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? '' : char;
  }).join('');
  const cleaned = printable.replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 120).trim();
  return cleaned === '' ? `${fallback}.pdf` : cleaned;
}

/**
 * The R2 namespace this credential's copies live in. A tenant's prefix carries
 * its id, so two tenants that reach one shared group cannot overwrite or read
 * each other's copies; the single-tenant deployment keeps the `pdfs/...` shape
 * an existing caller already retrieves. The id is one path segment, even if a
 * provisioning script ever chose id text with a separator in it.
 */
function objectNamespace(credential: ZoteroAccess): string {
  return credential.mode === 'tenant' ? tenantNamespace(credential.tenantId) : 'pdfs';
}

/**
 * What `zotero_download_pdf` answers once the copy is stored: the summary, a download link when one can be made, and,
 * when `inline` was asked for, the whole file as an embedded resource. Whether a client passes an embedded file to the
 * model is the client's decision (issue #61), so the text names every other way to the paper. A file over
 * `MAX_INLINE_PDF_BYTES` is never read for the purpose: `bytes` is null and the text says why. The link is made for
 * tenants only and a failure to make it is not a failure of the download (issue #90).
 */
async function pdfResult(
  credential: ZoteroAccess,
  copy: { summary: string; uri: string; objectKey: string; filename: string; size: number },
  inline: boolean,
  bytes: Uint8Array | null,
  host: McpHost | undefined,
): Promise<ToolResult> {
  const link =
    credential.mode === 'tenant' && host?.createDownloadLink !== undefined
      ? await host.createDownloadLink({
          tenantId: credential.tenantId,
          objectKey: copy.objectKey,
          filename: copy.filename,
        })
      : null;
  const limit = `${MAX_INLINE_PDF_BYTES / (1024 * 1024)} MB`;

  const notes: string[] = [];
  if (link !== null) {
    notes.push(
      `Download link (the PDF itself, ${copy.size} bytes, no sign-in needed, valid ${link.validMinutes} minutes): ${link.url}`,
    );
  }
  if (!inline) {
    notes.push(
      'The file is not attached to this result. Call again with inline: true to attach it as an embedded resource, ' +
        'or use zotero_fulltext for its text or zotero_pdf_pages with inline to see pages.',
    );
  } else if (bytes === null) {
    notes.push(
      `Not attached: the file is ${copy.size} bytes, over the ${limit} inline limit. Use the link above, zotero_fulltext ` +
        'for its text or zotero_pdf_pages to see pages.',
    );
  } else {
    notes.push(
      `The PDF (${copy.size} bytes) is attached below as an embedded resource. Not every client hands an embedded file to ` +
        'the model; if you cannot read it, use zotero_fulltext for the text or zotero_pdf_pages with inline to see pages.',
    );
  }
  const text = [copy.summary, ...notes].join('\n\n');

  if (link === null && !(inline && bytes !== null)) return text;
  const blocks: ToolContentBlock[] = [{ type: 'text', text }];
  if (link !== null) {
    blocks.push({
      type: 'resource_link',
      uri: link.url,
      name: copy.filename,
      mimeType: 'application/pdf',
      size: copy.size,
    });
  }
  if (inline && bytes !== null) {
    blocks.push({
      type: 'resource',
      resource: { uri: copy.uri, mimeType: 'application/pdf', blob: encodeBase64(bytes) },
    });
  }
  return blocks;
}

const downloadPdf: ToolDefinition<CopyToolAnnotations> = {
  name: 'zotero_download_pdf',
  title: 'Store a copy of a Zotero PDF',
  annotations: { ...COPY_HINTS, title: 'Store a copy of a Zotero PDF' },
  description:
    'To get the PDF itself, pass `inline: true`: a file up to ' +
    `${MAX_INLINE_PDF_BYTES / (1024 * 1024)} MB is attached as an embedded PDF resource. Every call also stores a copy and returns ` +
    "a ten-minute download link to it. Downloads a PDF attachment's bytes and stores them in the server's own object storage (an R2 " +
    'bucket), returning the object key and byte size. This changes nothing in Zotero: the library record is untouched and the copy ' +
    "is only in the server's storage. The key is deterministic: a copy still inside its retention window is " +
    'returned rather than downloaded again, and an expired one is deleted and fetched afresh. Refuses a linked (not imported) file, ' +
    'a non-PDF attachment, a body over 50 MB, a missing file (404) and a key without file read access (403), each with its own ' +
    'message. Whether a client shows an embedded file or follows the link depends on the client, so the text names the fallbacks ' +
    '(zotero_fulltext, zotero_pdf_pages).',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      attachmentKey: {
        type: 'string',
        description: 'Key of the PDF attachment item (itemType attachment), from zotero_list_children.',
      },
      inline: {
        type: 'boolean',
        description: `Also attach the PDF itself to the result as an embedded resource, if it is at most ${MAX_INLINE_PDF_BYTES / (1024 * 1024)} MB. Some clients ignore an embedded file. Default false.`,
      },
    },
    required: ['attachmentKey'],
    additionalProperties: false,
  },
  async run(env, args, signal, access, host) {
    const credential = access ?? singleTenantAccess(env);
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);
    const attachmentKey = requireKey(args, 'attachmentKey');
    const inline = args.inline === true;

    // The record decides whether a download is worth attempting at all: a bad
    // key, a non-attachment, a non-PDF type and a link rather than a stored file
    // are each reported here, before any bytes are requested.
    const record = await zget<ZoteroItem>(
      credential,
      library,
      `/items/${encodeURIComponent(attachmentKey)}`,
      { include: 'data' },
      signal,
    );
    const data: ZoteroItemData = record.data.data;
    if (!data || typeof data.itemType !== 'string') {
      throw new Error(
        `${attachmentKey} did not return an item record — pass a PDF attachment key from zotero_list_children`,
      );
    }
    if (data.itemType !== 'attachment') {
      throw new Error(
        `${attachmentKey} is a ${data.itemType}, not an attachment. Call zotero_list_children with a parent item key to find ` +
          'its attachment keys, then pass a PDF attachment key here.',
      );
    }

    const label = data.filename ?? data.title ?? attachmentKey;
    const declaredType = (data.contentType ?? '').toLowerCase();
    if (!declaredType.includes('pdf')) {
      throw new Error(
        `Refused (415 unsupported media type): ${attachmentKey} (${label}) is ` +
          `${data.contentType ? `"${data.contentType}"` : 'of unknown content type'}, not a PDF. Nothing was downloaded.`,
      );
    }

    const linkMode = data.linkMode ?? '';
    if (linkMode !== 'imported_file' && linkMode !== 'imported_url') {
      throw new Error(
        `${attachmentKey} is a ${linkMode || 'non-imported'} attachment: Zotero keeps only a link for it, not a stored file, ` +
          'so there is nothing to download. Open it where it lives instead.',
      );
    }

    const filename = objectFilename(data.filename ?? data.title, attachmentKey);
    const objectKey = `${objectNamespace(credential)}/${library.type}-${library.id}/${attachmentKey}/${filename}`;

    // The cache read carries the retention promise: a copy inside its window is
    // served from R2, an expired one is deleted and fetched from Zotero again.
    const resourceUri = `zotero://${library.type}/${library.id}/items/${attachmentKey}/${encodeURIComponent(filename)}`;
    const cached = await readCopy(env.PDF_BUCKET, objectKey);
    if (cached !== null) {
      const summary = [
        `Stored ${filename} — ${cached.size} bytes, ${cached.httpMetadata?.contentType ?? 'application/pdf'}.`,
        `Object key: ${objectKey}`,
        "A copy inside its retention window is already in the server's R2 bucket, retrievable by that key; nothing in Zotero changed.",
      ].join('\n');
      const copy = { summary, uri: resourceUri, objectKey, filename, size: cached.size };
      if (!inline || cached.size > MAX_INLINE_PDF_BYTES) return pdfResult(credential, copy, inline, null, host);
      // A racing delete between the read above and this one is a miss: fall through and fetch it again.
      const body = await env.PDF_BUCKET.get(objectKey);
      if (body !== null) {
        return pdfResult(credential, copy, true, new Uint8Array(await body.arrayBuffer()), host);
      }
    }

    const file = await zgetFile(credential, library, attachmentKey, signal);
    await env.PDF_BUCKET.put(objectKey, file.bytes, {
      httpMetadata: { contentType: file.contentType ?? 'application/pdf' },
      customMetadata: { library: `${library.type}-${library.id}`, attachmentKey },
    });

    // Put is not confirmation: the object is read back before it is reported,
    // and the size reported is the stored one.
    const stored = await env.PDF_BUCKET.head(objectKey);
    if (stored === null) {
      throw new Error(`The upload reported success but ${objectKey} is not readable back — treat the copy as missing.`);
    }

    const summary = [
      `Stored ${filename} — ${stored.size} bytes, ${file.contentType ?? 'application/pdf'}.`,
      `Object key: ${objectKey}`,
      "This is a copy in the server's R2 bucket, retrievable by that key; nothing in Zotero changed.",
    ].join('\n');
    return pdfResult(
      credential,
      { summary, uri: resourceUri, objectKey, filename, size: stored.size },
      inline,
      inline && stored.size <= MAX_INLINE_PDF_BYTES ? file.bytes : null,
      host,
    );
  },
};

// ---------------------------------------------------------------------------
// Page rendering. The PDF is read through the same client as the download and
// posted to the separate renderer; the PNGs are stored under the download's
// namespace. A tool returns keys and sizes; image bytes ride in the result only
// when `inline` asks for them, and then within `MAX_INLINE_BYTES`, because a
// base64 PNG per page adds up fast. The R2 copy is the default and stays either way.
// ---------------------------------------------------------------------------

/**
 * `pages` as the renderer wants it: the literal `first`, or 1-based numbers.
 * Every refusal here happens before the PDF is fetched, let alone rendered.
 */
function parsePagesArg(args: Record<string, unknown>): string {
  const value = optionalString(args, 'pages');
  const raw = (value ?? 'first').toLowerCase();
  if (raw === 'first') return 'first';

  const accepted = `"first" or a comma-separated list of 1-based page numbers such as "1,3,5"`;
  const parts = raw.split(',').map((part) => part.trim());
  if (parts.some((part) => !/^\d+$/.test(part) || Number(part) < 1)) {
    throw new Error(`"pages" must be ${accepted} (got "${value ?? ''}").`);
  }

  const numbers = parts.map(Number);
  const duplicate = numbers.find((page, index) => numbers.indexOf(page) !== index);
  if (duplicate !== undefined) {
    throw new Error(`"pages" names page ${duplicate} twice; each page is rendered once per call.`);
  }
  if (numbers.length > MAX_RENDER_PAGES) {
    throw new Error(
      `"pages" asks for ${numbers.length} pages; at most ${MAX_RENDER_PAGES} are rendered per call. ` +
        'Ask for a few and call again for the rest — nothing was rendered, so nothing was stored.',
    );
  }
  return numbers.join(',');
}

/** `dpi` bounded by the renderer's own ceiling, refused by name rather than clamped silently. */
function parseDpiArg(args: Record<string, unknown>): number {
  const value = args.dpi;
  if (value === undefined || value === null) return DEFAULT_RENDER_DPI;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`"dpi" must be a whole number of dots per inch, at least 1 (got "${String(value)}").`);
  }
  if (parsed > MAX_RENDER_DPI) {
    throw new Error(
      `"dpi" is ${parsed}; the renderer's cap is ${MAX_RENDER_DPI} dpi. Ask for ${MAX_RENDER_DPI} or less.`,
    );
  }
  return parsed;
}

/** The one tool that posts to the renderer, and therefore pays the render weight. */
export const RENDER_TOOL_NAME = 'zotero_pdf_pages';

interface InlinePage {
  page: number;
  width: number | string;
  height: number | string;
  png: Uint8Array;
}

/**
 * The `inline` answer: the summary, then each page as a caption and an image block, in the order asked for. Images are
 * added while their raw bytes fit `MAX_INLINE_BYTES`; a page that does not fit is named with its stored key's page number
 * and left out, so the model is told what it is missing rather than shown a shorter paper.
 */
function inlineResult(summary: string, pages: InlinePage[]): ToolContentBlock[] {
  const seen = new Set<number>();
  const attached: InlinePage[] = [];
  const omitted: number[] = [];
  let bytes = 0;
  for (const entry of pages) {
    if (seen.has(entry.page)) continue;
    seen.add(entry.page);
    if (bytes + entry.png.byteLength > MAX_INLINE_BYTES) {
      omitted.push(entry.page);
      continue;
    }
    bytes += entry.png.byteLength;
    attached.push(entry);
  }

  const list = (numbers: number[]) => numbers.join(', ');
  const notes: string[] = [];
  if (attached.length > 0) {
    notes.push(
      `${attached.length === 1 ? 'Page' : 'Pages'} ${list(attached.map((entry) => entry.page))} ${attached.length === 1 ? 'is' : 'are'} attached below as ${attached.length === 1 ? 'an image' : 'images'}, so figures and tables can be read.`,
    );
  }
  if (omitted.length > 0) {
    notes.push(
      `Not attached: ${omitted.length === 1 ? 'page' : 'pages'} ${list(omitted)}, because the images would pass the ${MAX_INLINE_BYTES / (1024 * 1024)} MB inline budget. ` +
        `${omitted.length === 1 ? 'It is' : 'They are'} stored under the key${omitted.length === 1 ? '' : 's'} above; ask for fewer pages at a time or a lower dpi to see ${omitted.length === 1 ? 'it' : 'them'}.`,
    );
  }

  const blocks: ToolContentBlock[] = [{ type: 'text', text: [summary, ...notes].join('\n\n') }];
  for (const entry of attached) {
    blocks.push(
      { type: 'text', text: `Page ${entry.page} (${entry.width}x${entry.height}):` },
      { type: 'image', data: encodeBase64(entry.png), mimeType: 'image/png' },
    );
  }
  return blocks;
}

const pdfPages: ToolDefinition<CopyToolAnnotations> = {
  name: RENDER_TOOL_NAME,
  title: 'Render pages of a Zotero PDF as PNGs',
  annotations: { ...COPY_HINTS, title: 'Render pages of a Zotero PDF as PNGs' },
  description:
    "Render selected pages of a PDF attachment as PNG images and store them in the server's own object storage (an R2 bucket), " +
    'returning one line per page with the object key, stored byte size and pixel dimensions; with `inline: true` the pages are also attached as images the model can read, held to a total size budget. ' +
    `At most ${MAX_RENDER_PAGES} pages per call (\`pages\` is "first", the default, or a comma-separated 1-based list such as "1,3,5"), ` +
    `at ${DEFAULT_RENDER_DPI} dpi by default, ${MAX_RENDER_DPI} at most. The keys are deterministic: a page inside its retention ` +
    "window is returned from storage, and an expired one is rendered again. This changes nothing in Zotero: only the server's own storage. Refuses more than " +
    `${MAX_RENDER_PAGES} pages, a dpi over ${MAX_RENDER_DPI}, a non-PDF attachment, and each renderer failure with its own message ` +
    "(unavailable, token rejected, or the renderer's own complaint).",
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      attachmentKey: {
        type: 'string',
        description: 'Key of the PDF attachment item (itemType attachment), from zotero_list_children.',
      },
      pages: {
        type: 'string',
        description: `"first" (default), or comma-separated 1-based page numbers, at most ${MAX_RENDER_PAGES} per call, e.g. "1,3,5".`,
      },
      dpi: {
        type: 'integer',
        description: `Resolution in dots per inch: ${DEFAULT_RENDER_DPI} by default, ${MAX_RENDER_DPI} at most.`,
        minimum: 1,
        maximum: MAX_RENDER_DPI,
      },
      inline: {
        type: 'boolean',
        description:
          `Attach the pages as images the model can see, in addition to their object keys. Up to ${MAX_RENDER_PAGES} pages; ` +
          `the images together are held to ${MAX_INLINE_BYTES / (1024 * 1024)} MB, and a page over that is named, not attached. Default false.`,
      },
    },
    required: ['attachmentKey'],
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    // Arguments first: a bad page list or dpi must cost no request at all.
    const attachmentKey = requireKey(args, 'attachmentKey');
    const pages = parsePagesArg(args);
    const dpi = parseDpiArg(args);
    // Inline adds the page images to the result; the page count is already bounded by `parsePagesArg`, and the byte
    // budget is applied in `inlineResult` once the sizes are known.
    const inline = args.inline === true;
    const library = await resolveTarget(env, credential, optionalString(args, 'library'), signal);

    // The record decides whether a render is worth attempting: a bad key, a
    // non-attachment and a non-PDF type are reported here, before any bytes move.
    const record = await zget<ZoteroItem>(
      credential,
      library,
      `/items/${encodeURIComponent(attachmentKey)}`,
      { include: 'data' },
      signal,
    );
    const data: ZoteroItemData = record.data.data;
    if (!data || typeof data.itemType !== 'string') {
      throw new Error(
        `${attachmentKey} did not return an item record — pass a PDF attachment key from zotero_list_children`,
      );
    }
    if (data.itemType !== 'attachment') {
      throw new Error(
        `${attachmentKey} is a ${data.itemType}, not an attachment. Call zotero_list_children with a parent item key to find ` +
          'its attachment keys, then pass a PDF attachment key here.',
      );
    }
    const label = data.filename ?? data.title ?? attachmentKey;
    if (!(data.contentType ?? '').toLowerCase().includes('pdf')) {
      throw new Error(
        `Refused (415 unsupported media type): ${attachmentKey} (${label}) is ` +
          `${data.contentType ? `"${data.contentType}"` : 'of unknown content type'}, not a PDF. Nothing was rendered.`,
      );
    }

    const prefix = `${objectNamespace(credential)}/${library.type}-${library.id}/${attachmentKey}/pages`;
    const requestedPages = pages === 'first' ? [1] : pages.split(',').map(Number);
    const pageKeys = requestedPages.map((page) => `${prefix}/page-${page}.png`);
    const cached = await Promise.all(pageKeys.map((key) => readCopy(env.PDF_BUCKET, key)));
    // Index-aligned with pageKeys: the stored object when it can be served, else null.
    const stored: Array<StoredObject | null> = cached.map((object) =>
      object !== null &&
      object.customMetadata?.dpi === String(dpi) &&
      object.customMetadata.width !== undefined &&
      object.customMetadata.height !== undefined &&
      object.customMetadata.pageCount !== undefined
        ? object
        : null,
    );

    // Inline needs the bytes of every stored page; a racing delete is a miss, not an error.
    const storedBytes = new Map<number, Uint8Array>();
    if (inline) {
      await Promise.all(
        stored.map(async (object, index) => {
          const key = pageKeys[index];
          if (object === null || key === undefined) return;
          const body = await env.PDF_BUCKET.get(key);
          if (body === null) {
            stored[index] = null;
            return;
          }
          storedBytes.set(index, new Uint8Array(await body.arrayBuffer()));
        }),
      );
    }

    const missing = requestedPages.filter((_, index) => stored[index] === null);
    const storedPages = stored.filter((object): object is StoredObject => object !== null);
    const sentence = (count: number, noun: string) => `${count === 1 ? `1 ${noun}` : `${count} ${noun}s`}`;
    const footer =
      "These PNGs are copies in the server's R2 bucket, retrievable by those keys; nothing in Zotero changed.";

    // The same retention read as the whole file: a fresh page is served from
    // R2, an expired one was deleted above and is rendered from Zotero again.
    if (missing.length === 0 && storedPages[0] !== undefined) {
      const lines = storedPages.map((object, index) => {
        const page = requestedPages[index];
        const key = pageKeys[index];
        return `page ${page} → ${key} — ${object.size} bytes, ${object.customMetadata?.width}x${object.customMetadata?.height} px`;
      });
      const pageCount = storedPages[0].customMetadata?.pageCount ?? '?';
      const summary = [
        `Returned ${sentence(storedPages.length, 'stored page')} of ${label} at ${dpi} dpi (the PDF has ${pageCount} pages).`,
        ...lines,
        footer,
      ].join('\n');

      if (!inline) return summary;

      return inlineResult(
        summary,
        requestedPages.map((page, index) => ({
          page,
          width: stored[index]?.customMetadata?.width ?? '?',
          height: stored[index]?.customMetadata?.height ?? '?',
          png: storedBytes.get(index) ?? new Uint8Array(),
        })),
      );
    }

    // Same reader as the download: the 50 MB cap, the PDF signature and the
    // link/404/403 cases all come from zgetFile, so there is one file path.
    // Only the pages that are not already stored go to the renderer: a page
    // that can be served is never rendered, rewritten or charged a slot again.
    const partial = storedPages.length > 0;
    const spec = partial ? [...new Set(missing)].join(',') : pages;
    const file = await zgetFile(credential, library, attachmentKey, signal);
    const rendered = await renderPdfPages(env, file.bytes, spec, dpi, signal);

    const renderedLines = new Map<number, string>();
    for (const page of rendered.pages) {
      const objectKey = `${prefix}/page-${page.page}.png`;
      await env.PDF_BUCKET.put(objectKey, page.png, {
        httpMetadata: { contentType: 'image/png' },
        customMetadata: {
          library: `${library.type}-${library.id}`,
          attachmentKey,
          page: String(page.page),
          dpi: String(dpi),
          width: String(page.width),
          height: String(page.height),
          pageCount: String(rendered.pageCount),
        },
      });

      // A put is not confirmation: head() the object and report the stored
      // size, exactly as the PDF download does.
      const verified = await env.PDF_BUCKET.head(objectKey);
      if (verified === null) {
        throw new Error(`The upload reported success but ${objectKey} is not readable back — treat it as missing.`);
      }
      renderedLines.set(
        page.page,
        `page ${page.page} → ${objectKey} — ${verified.size} bytes, ${page.width}x${page.height} px`,
      );
    }

    let lines: string[];
    if (partial) {
      lines = requestedPages.map((page, index) => {
        const object = stored[index];
        if (object) {
          return `page ${page} → ${pageKeys[index]} — ${object.size} bytes, ${object.customMetadata?.width}x${object.customMetadata?.height} px (stored)`;
        }
        const line = renderedLines.get(page);
        if (line === undefined) {
          throw new Error(`The renderer did not return page ${page}, so nothing is reported for it.`);
        }
        return `${line} (rendered)`;
      });
    } else {
      lines = [...renderedLines.values()];
    }

    const total = rendered.pageCount === 1 ? '1 page' : `${rendered.pageCount} pages`;
    const count = rendered.pages.length === 1 ? '1 page' : `${rendered.pages.length} pages`;
    const summary = [
      partial
        ? `Returned ${sentence(requestedPages.length, 'page')} of ${label} at ${dpi} dpi (the PDF has ${total}): ${storedPages.length} from the store, ${rendered.pages.length} rendered now.`
        : `Rendered ${count} of ${label} at ${dpi} dpi (the PDF has ${total}).`,
      ...lines,
      footer,
    ].join('\n');

    if (!inline) return summary;

    // Stored pages come from the bytes read above, new ones from the renderer, in the order they were asked for.
    const renderedByPage = new Map(rendered.pages.map((page) => [page.page, page]));
    return inlineResult(
      summary,
      requestedPages.map((page, index) => {
        const bytes = storedBytes.get(index);
        if (bytes !== undefined) {
          return {
            page,
            width: stored[index]?.customMetadata?.width ?? '?',
            height: stored[index]?.customMetadata?.height ?? '?',
            png: bytes,
          };
        }
        const fresh = renderedByPage.get(page);
        if (fresh === undefined)
          throw new Error(`The renderer did not return page ${page}, so there is no image to attach.`);
        return { page, width: fresh.width, height: fresh.height, png: fresh.png };
      }),
    );
  },
};

// ---------------------------------------------------------------------------
// Write tools. Each one: kill switch -> validate -> (confirm) -> write through
// the client -> read back -> report. None of them calls fetch itself.
// ---------------------------------------------------------------------------

const keysSchema = {
  type: 'array',
  items: { type: 'string' },
  minItems: 1,
  maxItems: MAX_WRITE_BATCH,
  description: `Zotero item keys, 1-${MAX_WRITE_BATCH}.`,
};

const createItem: ToolDefinition<WriteToolAnnotations> = {
  name: 'zotero_create_item',
  title: 'Create Zotero items',
  annotations: writeHints('Create Zotero items', false, false),
  description:
    `Create 1-${MAX_WRITE_BATCH} items in one batched request. Each item is { itemType, ...Zotero fields, creators?, tags?, collections? } ` +
    '(fields may sit at the top level or inside a "fields" object). A retry is safe only when it carries the same `write_token`: Zotero rejects ' +
    'the replay, nothing is created, and the result says the item already exists. Omit `write_token` and the server generates one for this call, ' +
    'so a client retry without it still duplicates. Every created item is read back before it is reported; the result lists one key per created item.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      write_token: {
        type: 'string',
        pattern: '^[0-9a-fA-F]{32}$',
        description:
          'Idempotency token: exactly 32 hex characters. Send the same value when retrying this call; a replay creates nothing and reports the item as already existing. Omit it and the server generates one for this call.',
      },
      items: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_WRITE_BATCH,
        items: {
          type: 'object',
          properties: {
            itemType: { type: 'string', description: 'Zotero item type, e.g. journalArticle, book.' },
            creators: {
              type: 'array',
              items: { type: 'object' },
              description: 'e.g. [{creatorType:"author", firstName, lastName}].',
            },
            tags: { type: 'array', items: { type: 'object' }, description: 'e.g. [{tag:"to-read"}].' },
            collections: {
              type: 'array',
              items: { type: 'string' },
              description: 'Collection keys to file the item in.',
            },
          },
          required: ['itemType'],
          additionalProperties: true,
        },
        description: 'Items to create. Any other Zotero field (title, date, DOI, ...) goes alongside itemType.',
      },
    },
    required: ['items'],
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    assertWritesEnabled(env);
    const writeToken = createToken(args);
    const drafts = requireObjectArray(args, 'items', MAX_WRITE_BATCH).map(parseDraft);
    const library = await resolveWriteTarget(env, credential, args, signal);

    const outcome = await createItems(credential, library, drafts, signal, { writeToken });
    const failures = outcome.failed.map((f) => `items[${f.index}]: ${f.message}`);
    // A replayed token created nothing now and returned no key; saying otherwise
    // would be a success claim the library cannot back up.
    const alreadyApplied = outcome.alreadyApplied.map((a) => `items[${a.index}]: ${a.message}`);
    const draftOf = new Map(outcome.created.map((c) => [c.key, drafts[c.index] ?? {}]));
    const verified = await verifyWrites(
      credential,
      library,
      'items',
      outcome.created.map((c) => c.key),
      (key, data) => {
        if (!data) return 'created, but not found on read-back';
        const wanted = draftOf.get(key) ?? {};
        const stale = Object.keys(wanted).filter((field) => !holds(data[field], wanted[field]));
        return stale.length > 0 ? `read-back differs from what was sent for: ${stale.join(', ')}` : null;
      },
      signal,
    );
    const indexOf = new Map(outcome.created.map((c) => [c.key, c.index]));
    return report(
      'Created',
      verified.ok.map((key) => `created ${key} (items[${indexOf.get(key)}])`),
      [...failures, ...alreadyApplied, ...verified.failures],
    );
  },
};

const updateItem: ToolDefinition<WriteToolAnnotations> = {
  name: 'zotero_update_item',
  title: 'Update Zotero items',
  annotations: writeHints('Update Zotero items', true, true),
  description:
    `Overwrite fields on 1-${MAX_WRITE_BATCH} existing items: items = [{ key, fields, version? }]. Each field you name replaces its ` +
    'previous value (the old value is lost). Pass `version` (from zotero_get_item) to fail rather than overwrite a concurrent edit; ' +
    'omit it and the current version is read first. Each item is read back and compared with what you set.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      items: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_WRITE_BATCH,
        items: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Item key to update.' },
            fields: { type: 'object', description: 'Fields to set, e.g. {"title":"New title","tags":[{"tag":"x"}]}.' },
            version: {
              type: 'integer',
              minimum: 0,
              description: 'Item version you read; a mismatch is reported as a conflict.',
            },
          },
          required: ['key', 'fields'],
          additionalProperties: false,
        },
      },
    },
    required: ['items'],
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    assertWritesEnabled(env);
    const updates = parseUpdates(args);
    const library = await resolveWriteTarget(env, credential, args, signal);

    const outcome = await updateItems(credential, library, updates, signal);
    const wanted = new Map(updates.map((u) => [u.key, u.fields]));
    const verified = await verifyWrites(
      credential,
      library,
      'items',
      outcome.succeeded,
      (key, data) => {
        if (!data) return 'updated, but not found on read-back';
        const fields = wanted.get(key) ?? {};
        const stale = Object.keys(fields).filter((field) => !holds(data[field], fields[field]));
        return stale.length > 0 ? `read-back still holds the old value for: ${stale.join(', ')}` : null;
      },
      signal,
    );
    return report(
      'Updated',
      verified.ok.map((key) => `updated ${key}`),
      [...outcomeFailures(outcome), ...verified.failures],
    );
  },
};

/** Trash and restore differ only in the client call and in what the read-back must show. */
function trashStateTool(
  name: string,
  title: string,
  description: string,
  hints: WriteToolAnnotations,
  call: (access: ZoteroAccess, library: LibraryTarget, keys: string[], signal?: AbortSignal) => Promise<WriteOutcome>,
  wantTrashed: boolean,
): ToolDefinition<WriteToolAnnotations> {
  return {
    name,
    title,
    annotations: hints,
    description,
    inputSchema: {
      type: 'object',
      properties: { library: LIBRARY_SCHEMA, keys: keysSchema },
      required: ['keys'],
      additionalProperties: false,
    },
    async run(env, args, signal, access) {
      const credential = access ?? singleTenantAccess(env);
      assertWritesEnabled(env);
      const keys = requireKeys(args, 'keys');
      const library = await resolveWriteTarget(env, credential, args, signal);

      const outcome = await call(credential, library, keys, signal);
      const verified = await verifyWrites(
        credential,
        library,
        'items',
        outcome.succeeded,
        (_key, data) => {
          if (!data) return 'not found on read-back (including trashed items)';
          const trashed = !isEmptyValue(data.deleted);
          if (trashed === wantTrashed) return null;
          return wantTrashed
            ? 'write succeeded but the item is not in the trash on read-back'
            : 'write succeeded but the item is still in the trash on read-back';
        },
        signal,
      );
      return report(
        wantTrashed ? 'Trashed' : 'Restored',
        verified.ok.map((key) => `${wantTrashed ? 'trashed' : 'restored'} ${key}`),
        [...outcomeFailures(outcome), ...verified.failures],
      );
    },
  };
}

const trashItem = trashStateTool(
  'zotero_trash_item',
  'Move Zotero items to the trash',
  `Move 1-${MAX_WRITE_BATCH} items to the Zotero trash. Reversible: zotero_restore_item puts them back. Prefer this over zotero_delete_item.`,
  writeHints('Move Zotero items to the trash', true, true),
  trashItems,
  true,
);

const restoreItem = trashStateTool(
  'zotero_restore_item',
  'Restore Zotero items from the trash',
  `Restore 1-${MAX_WRITE_BATCH} trashed items to the library.`,
  writeHints('Restore Zotero items from the trash', false, true),
  restoreItems,
  false,
);

/** Refuse (no API call) unless `confirm` is exactly the expected string. */
function requireConfirm(args: Record<string, unknown>, expected: string, what: string): void {
  const given = args.confirm;
  if (given !== expected) {
    throw new Error(
      `Refused: ${what} is permanent and was NOT performed. Set "confirm" to exactly "${expected}" to proceed` +
        `${typeof given === 'string' ? ` (got "${given}")` : ' (none given)'}. No request was made.`,
    );
  }
}

const deleteItem: ToolDefinition<WriteToolAnnotations> = {
  name: 'zotero_delete_item',
  title: 'Permanently delete Zotero items',
  annotations: writeHints('Permanently delete Zotero items', true, false),
  description:
    'PERMANENTLY delete items. There is no undo: they vanish from the library and from the trash. Use zotero_trash_item unless the user ' +
    'explicitly wants them gone for good. `confirm` must equal the keys joined with commas, in order, e.g. "AAAA1111,BBBB2222"; ' +
    'anything else is refused and nothing is deleted.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      keys: keysSchema,
      confirm: { type: 'string', description: 'The keys joined with "," exactly as given in `keys`.' },
    },
    required: ['keys', 'confirm'],
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    assertWritesEnabled(env);
    const keys = requireKeys(args, 'keys');
    requireConfirm(args, keys.join(','), 'permanent deletion of items');
    const library = await resolveWriteTarget(env, credential, args, signal);

    const outcome = await destroyItems(credential, library, keys, signal);
    const verified = await verifyWrites(
      credential,
      library,
      'items',
      outcome.succeeded,
      (_key, data) => (data ? 'DELETE succeeded but the item is still present on read-back' : null),
      signal,
    );
    return report(
      'Deleted',
      verified.ok.map((key) => `deleted ${key}`),
      [...outcomeFailures(outcome), ...verified.failures],
    );
  },
};

const createCollectionTool: ToolDefinition<WriteToolAnnotations> = {
  name: 'zotero_create_collection',
  title: 'Create a Zotero collection',
  annotations: writeHints('Create a Zotero collection', false, false),
  description:
    'Create a collection, optionally nested under parentCollection (a collection key). A retry is safe only with the same `write_token`: the replay creates nothing. Omit it and the server generates one for this call. Returns the new key.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      write_token: {
        type: 'string',
        pattern: '^[0-9a-fA-F]{32}$',
        description:
          'Idempotency token: exactly 32 hex characters. Send the same value when retrying this call; a replay creates nothing. Omit it and the server generates one for this call.',
      },
      name: { type: 'string', description: 'Collection name.' },
      parentCollection: {
        type: 'string',
        description: 'Key of the parent collection. Omit for a top-level collection.',
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    assertWritesEnabled(env);
    const writeToken = createToken(args);
    const name = requireString(args, 'name');
    const parentCollection = optionalString(args, 'parentCollection');
    const library = await resolveWriteTarget(env, credential, args, signal);

    const { key } = await createCollection(
      credential,
      library,
      parentCollection ? { name, parentCollection } : { name },
      signal,
      { writeToken },
    );
    const verified = await verifyWrites(
      credential,
      library,
      'collections',
      [key],
      (_k, data) => {
        if (!data) return 'created, but not found on read-back';
        if (!holds(data.name, name)) return `read-back name is "${String(data.name)}", expected "${name}"`;
        if (parentCollection && !holds(data.parentCollection, parentCollection))
          return 'read-back parentCollection differs';
        return null;
      },
      signal,
    );
    return report(
      'Created collection',
      verified.ok.map((k) => `created ${k} (${name})`),
      verified.failures,
    );
  },
};

const updateCollectionTool: ToolDefinition<WriteToolAnnotations> = {
  name: 'zotero_update_collection',
  title: 'Rename or move a Zotero collection',
  annotations: writeHints('Rename or move a Zotero collection', true, true),
  description:
    'Rename a collection (name) and/or move it under another collection (parentCollection key). The previous name or parent is overwritten. ' +
    'Give at least one of name / parentCollection.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      key: { type: 'string', description: 'Collection key (see zotero_collections).' },
      name: { type: 'string', description: 'New name.' },
      parentCollection: { type: 'string', description: 'Key of the new parent collection.' },
    },
    required: ['key'],
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    assertWritesEnabled(env);
    const key = requireKey(args, 'key');
    const name = optionalString(args, 'name');
    const parentCollection = optionalString(args, 'parentCollection');
    if (name === undefined && parentCollection === undefined) {
      throw new Error('Give at least one of "name" or "parentCollection" to change');
    }
    const fields: Record<string, unknown> = {};
    if (name !== undefined) fields.name = name;
    if (parentCollection !== undefined) fields.parentCollection = parentCollection;
    const library = await resolveWriteTarget(env, credential, args, signal);

    const current = await zget<{ version?: number; data?: { version?: number } }>(
      credential,
      library,
      `/collections/${encodeURIComponent(key)}`,
      {},
      signal,
    );
    const version = current.data.version ?? current.data.data?.version;
    if (typeof version !== 'number') throw new Error(`Zotero did not report a version for collection ${key}`);

    await updateCollection(credential, library, key, fields, version, signal);
    const verified = await verifyWrites(
      credential,
      library,
      'collections',
      [key],
      (_k, data) => {
        if (!data) return 'updated, but not found on read-back';
        const stale = Object.keys(fields).filter((field) => !holds(data[field], fields[field]));
        return stale.length > 0 ? `read-back still holds the old value for: ${stale.join(', ')}` : null;
      },
      signal,
    );
    return report(
      'Updated collection',
      verified.ok.map((k) => `updated ${k}`),
      verified.failures,
    );
  },
};

const deleteCollectionTool: ToolDefinition<WriteToolAnnotations> = {
  name: 'zotero_delete_collection',
  title: 'Permanently delete a Zotero collection',
  annotations: writeHints('Permanently delete a Zotero collection', true, false),
  description:
    'PERMANENTLY delete a collection (its items stay in the library, but the collection and its structure are gone). ' +
    '`confirm` must equal `key` exactly; anything else is refused and nothing is deleted.',
  inputSchema: {
    type: 'object',
    properties: {
      library: LIBRARY_SCHEMA,
      key: { type: 'string', description: 'Collection key.' },
      confirm: { type: 'string', description: 'The same key, repeated, to confirm.' },
    },
    required: ['key', 'confirm'],
    additionalProperties: false,
  },
  async run(env, args, signal, access) {
    const credential = access ?? singleTenantAccess(env);
    assertWritesEnabled(env);
    const key = requireKey(args, 'key');
    requireConfirm(args, key, 'permanent deletion of a collection');
    const library = await resolveWriteTarget(env, credential, args, signal);

    await destroyCollection(credential, library, key, signal);
    const verified = await verifyWrites(
      credential,
      library,
      'collections',
      [key],
      (_k, data) => (data ? 'DELETE succeeded but the collection is still present on read-back' : null),
      signal,
    );
    return report(
      'Deleted collection',
      verified.ok.map((k) => `deleted ${k}`),
      verified.failures,
    );
  },
};

export const TOOLS: ToolDefinition[] = [
  searchItems,
  getItem,
  citation,
  fulltext,
  collections,
  tags,
  libraries,
  createItem,
  updateItem,
  trashItem,
  restoreItem,
  deleteItem,
  createCollectionTool,
  updateCollectionTool,
  deleteCollectionTool,
  listChildren,
  getNote,
  getAnnotations,
  downloadPdf,
  pdfPages,
];

export function findTool(name: string): ToolDefinition | undefined {
  return TOOLS.find((tool) => tool.name === name);
}

/**
 * Whether a call can change the Zotero library: the question the OAuth scope check and the tenant's write opt-in both
 * ask. It is not the same question as `readOnlyHint`, which is a promise to the host that nothing at all is written. The
 * two copy tools answer that hint with `false` because they put a file in this server's own bucket, and answer this
 * question with "no", because the library record is untouched; a gate that conflated them demanded the `zotero.write`
 * scope and a write opt-in for reading a paper (issue #69). A name that is not a tool is not a write here, as before:
 * the dispatcher answers it.
 */
export function changesZotero(name: string): boolean {
  const tool = findTool(name);
  if (tool === undefined) return false;
  if (tool === downloadPdf || tool === pdfPages) return false;
  return tool.annotations.readOnlyHint !== true;
}

/** The tools whose cost a host's pacing note describes: the ones that batch keys or can fetch several pages. */
const PACING_TOOLS: ReadonlySet<string> = new Set(['zotero_search', 'zotero_list_children', 'zotero_get_annotations']);

/** The most characters of a host's note a client is shown; a runaway note must not swamp a description. */
const MAX_PACING_NOTE_CHARS = 1000;

/** The host's pacing note as it will be shown: trimmed and bounded, or null when there is none. */
export function pacingNoteOf(host: McpHost | undefined): string | null {
  const note = host?.pacingNote;
  if (typeof note !== 'string') return null;
  const trimmed = note.trim();
  return trimmed === '' ? null : trimmed.slice(0, MAX_PACING_NOTE_CHARS);
}

/**
 * Exported for the tool listing: everything a host needs, nothing internal. A host that meters its callers passes
 * itself, and its pacing note joins the descriptions it applies to; with no host, or none that supplies one, the
 * catalogue carries no deployment's limits.
 */
export function toolCatalog(host?: McpHost): {
  name: string;
  title: string;
  description: string;
  annotations: ToolAnnotations;
  inputSchema: Record<string, unknown>;
}[] {
  const note = pacingNoteOf(host);
  return TOOLS.map(({ name, title, description, annotations, inputSchema }) => ({
    name,
    title,
    description: note !== null && PACING_TOOLS.has(name) ? `${description} ${note}` : description,
    annotations,
    inputSchema,
  }));
}
