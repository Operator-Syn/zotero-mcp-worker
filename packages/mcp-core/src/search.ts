/**
 * The search behind `zotero_search` (issue #363): offsets, tags that sit on child items, and the notes and
 * annotations filters. Every fetch here is bounded by a constant in `./batch`, and `toolReadUnits` there prices a
 * call from the same constants, so the number of upstream requests a call can make never exceeds what the gate
 * charged for it.
 *
 * Why the tag filter needed work. Zotero's `/items/top` returns top-level items and applies `tag` to the tags those
 * items carry themselves. `zotero_tags` reads `/tags`, which counts a tag wherever it sits, including on a child
 * note, an attachment or an annotation. A tag that lives only on a child therefore showed a count in one tool and
 * returned nothing from the other. The fix is to ask `/items` (every item, children included) for the tag and walk
 * each match up to its top-level item with `itemKey` lookups, never one request per match.
 * https://www.zotero.org/support/dev/web_api/v3/basics
 */

import {
  ANNOTATION_SCAN_PAGES,
  ATTACHMENT_LOOKUPS,
  FLAG_SEARCH_PAGES,
  isNegatedTag,
  NOTE_SCAN_PAGES,
  SCAN_PAGE_SIZE,
  SEARCH_RAW_PAGE,
  TAG_RESOLVE_CALLS,
} from './batch';
import { summaryLine, type ZoteroItem } from './shape';
import { type LibraryTarget, type ZoteroCredential, zget } from './zotero';

export interface SearchQuery {
  q?: string | undefined;
  qmode?: string | undefined;
  itemType?: string | undefined;
  tag?: string | undefined;
  collection?: string | undefined;
  sort: string;
  direction: string;
  limit: number;
  start: number;
  hasNotes: boolean;
  hasAnnotations: boolean;
}

export interface SearchOutcome {
  /** The items to list, in Zotero's order, at most `limit`. */
  items: ZoteroItem[];
  /** What Zotero reports matching the request before the child lookups and the filters, or null. */
  total: number | null;
  /** Where the next page starts in Zotero's own result order, or null when nothing more remains. */
  next: number | null;
  /** Sentences about what was and was not covered, for the reader. */
  notes: string[];
}

/** An item to list and where in Zotero's result order it first appeared. */
interface Entry {
  item: ZoteroItem;
  raw: number;
}

const ITEM_KEY_CHUNK = 50;

/**
 * Whether an item type satisfies a Zotero `itemType` expression, for the one place the type is applied here rather
 * than by Zotero: items found through their children. The syntax is Zotero's own: `a || b` is OR, a leading `-`
 * excludes a type and `\-` is a literal hyphen. A value matches when it is one of the positive terms (any, if there
 * are none) and none of the excluded ones.
 */
export function matchesItemType(itemType: string, expression: string): boolean {
  const positive: string[] = [];
  const negative: string[] = [];
  for (const raw of expression.split('||')) {
    const term = raw.trim();
    if (term.startsWith('\\-')) positive.push(term.slice(1));
    else if (term.startsWith('-')) negative.push(term.slice(1));
    else if (term !== '') positive.push(term);
  }
  return (positive.length === 0 || positive.includes(itemType)) && !negative.includes(itemType);
}

/** Whether the search is answered through the children's tags: a tag is given and it is not negated. */
function resolvesTag(query: Pick<SearchQuery, 'tag'>): boolean {
  return query.tag !== undefined && !isNegatedTag(query.tag);
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

async function lookup(
  credential: ZoteroCredential,
  library: LibraryTarget,
  keys: string[],
  signal?: AbortSignal,
): Promise<Map<string, ZoteroItem>> {
  const found = new Map<string, ZoteroItem>();
  for (let at = 0; at < keys.length; at += ITEM_KEY_CHUNK) {
    const chunk = keys.slice(at, at + ITEM_KEY_CHUNK);
    const { data } = await zget<ZoteroItem[]>(
      credential,
      library,
      '/items',
      { itemKey: chunk.join(','), limit: ITEM_KEY_CHUNK },
      signal,
    );
    for (const item of data) found.set(item.key, item);
  }
  return found;
}

/**
 * Walk each match up to its top-level item: a note or an attachment to its item, an annotation to its attachment and
 * then its item. At most `TAG_RESOLVE_CALLS` lookups, each for the distinct parents of the whole page. A match whose
 * parent cannot be read (it is in the trash, or the key cannot see it) is counted, not silently dropped.
 */
async function resolveToTopLevel(
  credential: ZoteroCredential,
  library: LibraryTarget,
  page: ZoteroItem[],
  firstRaw: number,
  signal?: AbortSignal,
): Promise<{ entries: Entry[]; unreadable: number }> {
  let current: Entry[] = page.map((item, index) => ({ item, raw: firstRaw + index }));
  const topLevel: Entry[] = [];
  let unreadable = 0;

  for (let hop = 0; ; hop += 1) {
    topLevel.push(...current.filter((entry) => !entry.item.data.parentItem));
    const pending = current.filter((entry) => entry.item.data.parentItem);
    if (pending.length === 0) break;
    if (hop >= TAG_RESOLVE_CALLS) {
      unreadable += pending.length;
      break;
    }
    const wanted = [...new Set(pending.map((entry) => entry.item.data.parentItem as string))];
    const parents = await lookup(credential, library, wanted, signal);
    current = [];
    for (const entry of pending) {
      const parent = parents.get(entry.item.data.parentItem as string);
      if (parent === undefined) unreadable += 1;
      else current.push({ item: parent, raw: entry.raw });
    }
  }

  const seen = new Set<string>();
  const entries = topLevel
    .sort((a, b) => a.raw - b.raw)
    .filter((entry) => {
      if (seen.has(entry.item.key)) return false;
      seen.add(entry.item.key);
      return true;
    });
  return { entries, unreadable };
}

interface Scan {
  /** Keys of top-level items that have what was scanned for. */
  owners: Set<string>;
  scanned: number;
  total: number | null;
  truncated: boolean;
  /** Annotated attachments that could not be traced to their item for want of lookups. */
  untraced: number;
}

/** Pages of a library-wide itemType query, each child's `parentItem` collected. */
async function scanChildren(
  credential: ZoteroCredential,
  library: LibraryTarget,
  itemType: 'note' | 'annotation',
  maxPages: number,
  signal?: AbortSignal,
): Promise<{ parents: Set<string>; scanned: number; total: number | null; truncated: boolean }> {
  const parents = new Set<string>();
  let scanned = 0;
  let total: number | null = null;
  let truncated = false;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await zget<ZoteroItem[]>(
      credential,
      library,
      '/items',
      { itemType, limit: SCAN_PAGE_SIZE, start: page === 0 ? undefined : page * SCAN_PAGE_SIZE },
      signal,
    );
    total = result.total;
    for (const child of result.data) if (child.data.parentItem) parents.add(child.data.parentItem);
    scanned += result.data.length;
    const lastPage = result.data.length < SCAN_PAGE_SIZE || (total !== null && scanned >= total);
    if (lastPage) return { parents, scanned, total, truncated: false };
    truncated = true;
  }
  return { parents, scanned, total, truncated };
}

async function scanNotes(credential: ZoteroCredential, library: LibraryTarget, signal?: AbortSignal): Promise<Scan> {
  const found = await scanChildren(credential, library, 'note', NOTE_SCAN_PAGES, signal);
  return { owners: found.parents, scanned: found.scanned, total: found.total, truncated: found.truncated, untraced: 0 };
}

/** An annotation sits on an attachment; the item that has it is the attachment's parent, or the attachment itself. */
async function scanAnnotations(
  credential: ZoteroCredential,
  library: LibraryTarget,
  signal?: AbortSignal,
): Promise<Scan> {
  const found = await scanChildren(credential, library, 'annotation', ANNOTATION_SCAN_PAGES, signal);
  const attachments = [...found.parents];
  const traceable = attachments.slice(0, ITEM_KEY_CHUNK * ATTACHMENT_LOOKUPS);
  const owners = new Set<string>();
  for (const [key, attachment] of await lookup(credential, library, traceable, signal)) {
    owners.add(attachment.data.parentItem ?? key);
  }
  return {
    owners,
    scanned: found.scanned,
    total: found.total,
    truncated: found.truncated,
    untraced: attachments.length - traceable.length,
  };
}

function scanNote(label: 'note' | 'annotation', scan: Scan): string[] {
  const lines: string[] = [];
  if (scan.truncated) {
    const of = scan.total === null ? `the first ${scan.scanned}` : `${scan.scanned} of ${scan.total}`;
    lines.push(
      `The ${label} scan was cut short: ${of} ${label}s were read, so items whose ${label}s lie beyond them may be ` +
        'missing from this result.',
    );
  }
  if (scan.untraced > 0) {
    lines.push(
      `${scan.untraced} annotated ${plural(scan.untraced, 'attachment', 'attachments')} could not be traced to ` +
        'their items, so items that have them may be missing from this result.',
    );
  }
  return lines;
}

export async function searchLibrary(
  credential: ZoteroCredential,
  library: LibraryTarget,
  query: SearchQuery,
  signal?: AbortSignal,
): Promise<SearchOutcome> {
  // A negated tag ("items without foo") is answered by the top-level items' own tags, exactly as before: widened to
  // every item it would match each note that lacks the tag and list its parent. Only a positive tag is resolved.
  const negatedTag = query.tag !== undefined && isNegatedTag(query.tag);
  const tagged = query.tag !== undefined && !negatedTag;
  const flagged = query.hasNotes || query.hasAnnotations;
  const collection = query.collection === undefined ? '' : `/collections/${encodeURIComponent(query.collection)}`;
  // Children carry the tag, so a tag search must see every item; otherwise only the top-level ones are asked for.
  const path = `${collection}${tagged ? '/items' : '/items/top'}`;

  const fetchPage = (start: number, limit: number) =>
    zget<ZoteroItem[]>(
      credential,
      library,
      path,
      {
        q: query.q,
        qmode: query.qmode,
        // A child is never of the item's type, so under a tag the type is applied to the items found.
        itemType: tagged ? undefined : query.itemType,
        tag: query.tag,
        limit,
        start: start > 0 ? start : undefined,
        sort: query.sort,
        direction: query.direction,
      },
      signal,
    );

  const notes: string[] = [];
  let unreadable = 0;

  const toEntries = async (page: ZoteroItem[], firstRaw: number): Promise<Entry[]> => {
    if (!tagged) return page.map((item, index) => ({ item, raw: firstRaw + index }));
    const resolved = await resolveToTopLevel(credential, library, page, firstRaw, signal);
    unreadable += resolved.unreadable;
    const wanted = query.itemType;
    return wanted === undefined
      ? resolved.entries
      : resolved.entries.filter((entry) => matchesItemType(entry.item.data.itemType, wanted));
  };

  let items: ZoteroItem[];
  let total: number | null;
  let next: number | null;

  if (!flagged) {
    const { data, total: reported } = await fetchPage(query.start, query.limit);
    total = reported;
    items = (await toEntries(data, query.start)).map((entry) => entry.item);
    const consumed = query.start + data.length;
    next = (total !== null ? consumed < total : data.length === query.limit) ? consumed : null;
  } else {
    const [noteScan, annotationScan] = [
      query.hasNotes ? await scanNotes(credential, library, signal) : null,
      query.hasAnnotations ? await scanAnnotations(credential, library, signal) : null,
    ];
    if (noteScan) notes.push(...scanNote('note', noteScan));
    if (annotationScan) notes.push(...scanNote('annotation', annotationScan));
    const passes = (key: string) =>
      (noteScan === null || noteScan.owners.has(key)) && (annotationScan === null || annotationScan.owners.has(key));

    const matches: Entry[] = [];
    let cursor = query.start;
    let exhausted = false;
    total = null;
    for (let pages = 0; pages < FLAG_SEARCH_PAGES && !exhausted; pages += 1) {
      const { data, total: reported } = await fetchPage(cursor, SEARCH_RAW_PAGE);
      total = reported;
      matches.push(...(await toEntries(data, cursor)).filter((entry) => passes(entry.item.key)));
      cursor += data.length;
      exhausted = data.length < SEARCH_RAW_PAGE || (total !== null && cursor >= total);
      if (matches.length > query.limit) break;
    }
    items = matches.slice(0, query.limit).map((entry) => entry.item);
    const overflow = matches[query.limit];
    next = overflow !== undefined ? overflow.raw : exhausted ? null : cursor;
    const checked = Math.max(0, cursor - query.start);
    const flags = [query.hasNotes ? 'hasNotes (a child note)' : null, query.hasAnnotations ? 'hasAnnotations' : null]
      .filter(Boolean)
      .join(' and ');
    notes.unshift(
      `Filtered by ${flags}: ${checked} search ${plural(checked, 'result was', 'results were')} checked from offset ` +
        `${query.start}${total === null ? '' : ` of ${total}`}.`,
    );
    if (!exhausted && overflow === undefined) {
      notes.push(`The search stopped after ${FLAG_SEARCH_PAGES} pages to bound the work; the rest was not checked.`);
    }
  }

  if (tagged) {
    const tagTotal = total ?? items.length;
    notes.unshift(
      `An item is listed when it carries the tag itself or has a child note, attachment or annotation that does; ` +
        `${tagTotal} ${plural(tagTotal, 'item carries', 'items carry')} the tag in all (children counted), ` +
        `listed here as the items they belong to.`,
    );
  }
  if (negatedTag) {
    notes.unshift(
      'A negated tag filter applies to the own tags of top-level items; tags on their child notes, attachments or ' +
        'annotations are not considered.',
    );
  }
  if (unreadable > 0) {
    notes.push(
      `${unreadable} ${plural(unreadable, 'match belongs', 'matches belong')} to an item that could not be read ` +
        '(it may be in the trash), so it is not listed.',
    );
  }
  return { items, total, next, notes };
}

/** The text a model reads: the count and range, one line per item, what was not covered, and where the next page starts. */
export function formatSearch(outcome: SearchOutcome, query: SearchQuery, emptyHint: string): string {
  const { items, total, next, notes } = outcome;
  const flagged = query.hasNotes || query.hasAnnotations;
  const nextLine = next === null ? null : `More remain: call again with start=${next} for the next page.`;

  if (items.length === 0) {
    if (!flagged && !resolvesTag(query) && query.start > 0 && total !== null && total > 0 && query.start >= total) {
      return [
        `No items at offset ${query.start}: the search matches ${total} in total, so start must be below ${total}.`,
      ].join('\n');
    }
    return [
      `No items matched${query.q ? ` "${query.q}"` : ''}.`,
      emptyHint,
      ...notes,
      ...(nextLine === null ? [] : [nextLine]),
    ].join('\n');
  }

  const from = query.start > 0 ? ` (from offset ${query.start})` : '';
  const counted =
    !flagged && !resolvesTag(query) && total !== null && (total > items.length || query.start > 0)
      ? `Showing ${items.length} of ${total} matching items${from}.`
      : `${items.length} matching ${plural(items.length, 'item', 'items')}${from}.`;
  const closing = nextLine ?? (counted.startsWith('Showing') ? 'That is the last page.' : null);

  return [
    counted,
    '',
    ...items.map(summaryLine),
    ...(notes.length > 0 ? ['', ...notes] : []),
    ...(closing ? ['', closing] : []),
  ].join('\n');
}
