/**
 * How big a read call is, decided once from its arguments (issue #363).
 *
 * A batched call spends one key per upstream request, so what it costs must follow the keys it carries and not
 * the one request it arrives in, or batching would be a way round the limits. This file is that decision. The
 * tools read their keys through `parseKeyArguments`, and a host that prices requests before it dispatches them
 * (the hosted Worker's tenant gate) asks `toolReadUnits` about the same arguments, so the charge and the work
 * cannot disagree: the gate never has to guess what a tool will do, because it runs the tool's own parser.
 *
 * Pure: no `fetch`, no clock, no `env`. A refused argument costs one unit, because a refusal does no upstream
 * work and billing a caller for the size of its own mistake would be billing the attack for its refusal.
 */

/** The most keys one batched call takes. */
export const MAX_ITEM_KEYS = 25;

/** `zotero_get_annotations` reads each attachment twice: the item, then its children. */
export const ANNOTATION_READS_PER_KEY = 2;

/** `zotero_search` with a flag or a tag: raw items asked of Zotero per page, and pages per call. */
export const SEARCH_RAW_PAGE = 50;
export const FLAG_SEARCH_PAGES = 4;
/** Library-wide scan pages (100 items each) for notes and for annotations. */
export const SCAN_PAGE_SIZE = 100;
export const NOTE_SCAN_PAGES = 5;
export const ANNOTATION_SCAN_PAGES = 5;
/** Lookups of 50 annotation parents (attachments) by key, to find the item each belongs to. */
export const ATTACHMENT_LOOKUPS = 4;
/** A tag found on a child resolves up to this many levels to its item: note → item, annotation → attachment → item. */
export const TAG_RESOLVE_CALLS = 2;

const SINGULAR_NAMES = ['key', 'itemKey', 'attachmentKey', 'noteKey'] as const;
const PLURAL_NAMES = ['keys', 'itemKeys', 'attachmentKeys'] as const;
/** A Zotero key is eight characters; anything else cannot name an item and never reaches a URL. */
const KEY_SHAPE = /^[A-Za-z0-9]{8}$/;

export type KeyArguments =
  | {
      ok: true;
      /** Distinct keys, in the order given, upper-cased for a list. One entry for the single form. */
      keys: string[];
      /** Entries dropped because an earlier one named the same key. */
      duplicates: number;
      /** True for a list, false for the single form. */
      batched: boolean;
    }
  | { ok: false; message: string };

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/**
 * The keys a read tool is asked about, from either form: one key under its own name or a synonym, or a list under
 * `itemKeys`, `attachmentKeys` or `keys`. Both forms at once, two list names at once, a list that is not an array of
 * well-formed key strings, an empty list and a list over `MAX_ITEM_KEYS` are refused whole, before anything
 * upstream. The length is checked before any element is read, so a huge array costs one comparison.
 */
export function parseKeyArguments(args: Record<string, unknown>, preferred: 'itemKey' | 'attachmentKey'): KeyArguments {
  const singulars = [preferred, ...SINGULAR_NAMES].filter((name) => present(args[name]));
  const plurals = PLURAL_NAMES.filter((name) => present(args[name]));

  if (plurals.length > 1) {
    return {
      ok: false,
      message: `pass one list of keys, not ${plurals.map((name) => `"${name}"`).join(' and ')} together`,
    };
  }
  if (plurals.length === 1 && singulars.length > 0) {
    return { ok: false, message: `pass either one key ("${preferred}") or a list ("${preferred}s"), not both` };
  }

  if (plurals.length === 0) {
    for (const name of [preferred, ...SINGULAR_NAMES]) {
      const value = args[name];
      if (typeof value === 'string' && value.trim() !== '') {
        return { ok: true, keys: [value.trim()], duplicates: 0, batched: false };
      }
    }
    return {
      ok: false,
      message:
        `"${preferred}" is required and must be a non-empty string ` +
        `(${SINGULAR_NAMES.join(', ')} are accepted as synonyms), or pass "${preferred}s" with up to ` +
        `${MAX_ITEM_KEYS} keys`,
    };
  }

  const listName = plurals[0] as (typeof PLURAL_NAMES)[number];
  const list = args[listName];
  if (!Array.isArray(list) || list.length === 0) {
    return { ok: false, message: `"${listName}" must be a non-empty array of item keys` };
  }
  if (list.length > MAX_ITEM_KEYS) {
    return { ok: false, message: `"${listName}" accepts at most ${MAX_ITEM_KEYS} keys per call (got ${list.length})` };
  }

  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry !== 'string' || !KEY_SHAPE.test(entry.trim())) {
      return { ok: false, message: `"${listName}" must contain only 8-character item keys such as XAAY76XG` };
    }
    seen.add(entry.trim().toUpperCase());
  }
  return { ok: true, keys: [...seen], duplicates: list.length - seen.size, batched: true };
}

/**
 * Whether a tag expression negates anything. Zotero's syntax (https://www.zotero.org/support/dev/web_api/v3/basics):
 * `||` separates alternatives, a leading `-` negates one and `\-` is a literal first-character hyphen. A negated
 * expression means "items lacking this tag", which is answered by the top-level items' own tags and must never be
 * widened to the children: asked of every item, each note without the tag would match and resolve to its parent.
 * Any negated alternative counts, so an expression this cannot tell apart is kept on the plain path.
 */
export function isNegatedTag(tag: string): boolean {
  return tag.split('||').some((alternative) => alternative.trim().startsWith('-'));
}

/** What the tool sees as a tag: a non-blank string. Anything else is refused by the tool before it fetches. */
function hasTag(args: Record<string, unknown>): boolean {
  return typeof args.tag === 'string' && args.tag.trim() !== '';
}

/** A tag filter that is resolved to parent items: present and not negated. Priced and run by the same test. */
function resolvesTag(args: Record<string, unknown>): boolean {
  return hasTag(args) && !isNegatedTag((args.tag as string).trim());
}

/** The read-back one write call makes after its Zotero writes, one request for up to 50 objects. */
export const WRITE_READ_BACK = 1;
/** The version read one existing object needs before it can be patched or deleted when no version was supplied. */
export const VERSION_READ = 1;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a single-key tool has the key it needs: a non-empty string under its own name or any synonym. */
const KEY_SYNONYMS = ['key', 'itemKey', 'attachmentKey', 'noteKey'] as const;
function hasOneKey(args: Record<string, unknown>): boolean {
  return KEY_SYNONYMS.some((name) => typeof args[name] === 'string' && (args[name] as string).trim() !== '');
}

/**
 * The keys of a write tool, exactly as `requireKeys` reads them: 1-50 distinct non-empty strings, trimmed, in the
 * order given (the tool refuses a duplicate, because a repeat would act on the same object twice). Null when the
 * tool would refuse, so the price falls back to one rather than undercharging a call that runs.
 */
function writeKeys(args: Record<string, unknown>): string[] | null {
  const list = args.keys;
  if (!Array.isArray(list) || list.length === 0 || list.length > 50) return null;
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string' || entry.trim() === '') return null;
    const key = entry.trim();
    if (seen.has(key)) return null;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/** One tool call's price, worst case, from its arguments alone. Null when the tool would refuse the call. */
function writeUnits(name: string, args: Record<string, unknown>): number | null {
  switch (name) {
    case 'zotero_create_item': {
      const items = args.items;
      if (!Array.isArray(items) || items.length === 0 || items.length > 50) return null;
      // One POST carries all of them (50 is under the client's own 100-object bound); one read-back follows.
      return items.every(
        (entry) =>
          isPlainObject(entry) &&
          typeof (entry as Record<string, unknown>).itemType === 'string' &&
          ((entry as Record<string, unknown>).itemType as string).trim() !== '',
      )
        ? 1 + WRITE_READ_BACK
        : null;
    }
    case 'zotero_update_item': {
      const items = args.items;
      if (!Array.isArray(items) || items.length === 0 || items.length > 50) return null;
      let units = 0;
      const seen = new Set<string>();
      for (const entry of items) {
        if (!isPlainObject(entry)) return null;
        const record = entry as Record<string, unknown>;
        if (typeof record.key !== 'string' || record.key.trim() === '') return null;
        if (!isPlainObject(record.fields) || Object.keys(record.fields).length === 0) return null;
        // Each item is patched on its own; without a version (null counts as absent, as the tool reads it) the
        // current one is read first. A version, when given, is a non-negative integer or the tool refuses.
        const version = record.version;
        const hasVersion = version !== undefined && version !== null;
        if (hasVersion && (typeof version !== 'number' || !Number.isInteger(version) || version < 0)) return null;
        const key = record.key.trim();
        if (seen.has(key)) return null;
        seen.add(key);
        units += 1 + (hasVersion ? 0 : VERSION_READ);
      }
      return units + WRITE_READ_BACK;
    }
    case 'zotero_trash_item':
    case 'zotero_restore_item': {
      // Same patch-each path as an update, with the deleted field supplied by the tool.
      const keys = writeKeys(args);
      return keys === null ? null : keys.length * (1 + VERSION_READ) + WRITE_READ_BACK;
    }
    case 'zotero_delete_item': {
      // The tool refuses unless confirm is the keys joined with commas, so a mismatch never reaches Zotero.
      const keys = writeKeys(args);
      if (keys === null || args.confirm !== keys.join(',')) return null;
      return keys.length * (1 + VERSION_READ) + WRITE_READ_BACK;
    }
    case 'zotero_create_collection': {
      const named = typeof args.name === 'string' && args.name.trim() !== '';
      const parent = args.parentCollection;
      const parentOk = parent === undefined || parent === null || (typeof parent === 'string' && parent.trim() !== '');
      return named && parentOk ? 1 + WRITE_READ_BACK : null;
    }
    case 'zotero_update_collection': {
      // Name and/or parentCollection, at least one: the handler builds the fields itself.
      const key = args.key;
      const named = typeof args.name === 'string' && args.name.trim() !== '';
      const moved = typeof args.parentCollection === 'string' && args.parentCollection.trim() !== '';
      return typeof key === 'string' && key.trim() !== '' && (named || moved)
        ? VERSION_READ + 1 + WRITE_READ_BACK
        : null;
    }
    case 'zotero_delete_collection': {
      const key = args.key;
      return typeof key === 'string' && key.trim() !== '' && args.confirm === key.trim()
        ? VERSION_READ + 1 + WRITE_READ_BACK
        : null;
    }
    default:
      return null;
  }
}

/**
 * The read-equivalents one call to `name` can cost, from its arguments alone. Every tool is priced by the Zotero
 * requests it can make, worst case (issue #372): one per ordinary read, one per distinct key for a batched one (two
 * for annotations, which read each attachment twice), for `zotero_search` the upstream pages a tag or a flag lets it
 * fetch, and for a write its Zotero writes plus the version reads and the one read-back that verify them. Library
 * resolution costs nothing (the tenant's reach is local) and retries are not charged. `zotero_pdf_pages` is priced
 * by the host as a render before this is asked. It is a ceiling decided before the tool runs and never refunded,
 * which is what makes it safe to charge up front: a cheaper answer when the work turns out small is a price a
 * caller could farm. A call the tool would refuse costs one, because a refusal does no upstream work.
 */
export function toolReadUnits(name: string, args: Record<string, unknown>): number {
  if (name === 'zotero_list_children' || name === 'zotero_get_annotations') {
    const parsed = parseKeyArguments(args, name === 'zotero_list_children' ? 'itemKey' : 'attachmentKey');
    if (!parsed.ok) return 1;
    return parsed.keys.length * (name === 'zotero_get_annotations' ? ANNOTATION_READS_PER_KEY : 1);
  }
  if (name === 'zotero_search') {
    const notes = args.hasNotes === true;
    const annotations = args.hasAnnotations === true;
    const pages = notes || annotations ? FLAG_SEARCH_PAGES : 1;
    const perPage = 1 + (resolvesTag(args) ? TAG_RESOLVE_CALLS : 0);
    return (
      pages * perPage + (notes ? NOTE_SCAN_PAGES : 0) + (annotations ? ANNOTATION_SCAN_PAGES + ATTACHMENT_LOOKUPS : 0)
    );
  }
  if (name === 'zotero_get_item' || name === 'zotero_fulltext') {
    // The item record, its children, and for get_item the collection names: each is one request.
    return hasOneKey(args) ? 3 : 1;
  }
  if (name === 'zotero_citation') {
    // One rendered record per key, at most 25; the tool refuses an empty entry, so that call never runs.
    const keys = args.keys;
    return Array.isArray(keys) &&
      keys.length >= 1 &&
      keys.length <= 25 &&
      keys.every((k) => typeof k === 'string' && (k as string).trim() !== '')
      ? keys.length
      : 1;
  }
  if (name === 'zotero_download_pdf' || name === 'zotero_pdf_pages') {
    // The attachment record decides whether the work is worth attempting, then the file itself. pdf_pages is priced
    // by the host as a render before this is asked; this is the Zotero part inside that weight.
    return hasOneKey(args) ? 2 : 1;
  }
  const write = writeUnits(name, args);
  return write ?? 1;
}
