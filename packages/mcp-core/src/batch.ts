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

/**
 * What a client is told about the hosted service's pacing, in a tool description and in the server instructions.
 * The numbers are the hosted gate's (`RATE_BURST` and `RATE_REFILL_PER_SECOND` in `@zmcp/core`), which this package
 * may not import, so `apps/mcp/tests` pins this sentence to those constants instead.
 */
export const HOSTED_PACING_NOTE =
  'On the hosted service every read costs one unit of a 360-unit burst that refills 1 a second (a donor boost doubles both); ' +
  `a call that names several keys costs one unit per key, at most ${MAX_ITEM_KEYS} keys per call, and a page render costs 20.`;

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

/**
 * The read-equivalents one call to `name` can cost, from its arguments alone: one for an ordinary call, one per
 * distinct key for a batched one, and for `zotero_search` the upstream pages a tag or a flag lets it fetch, worst
 * case. It is a ceiling decided before the tool runs and never refunded, which is what makes it safe to charge
 * up front: a cheaper answer when the work turns out small is a price a caller could farm.
 */
export function toolReadUnits(name: string, args: Record<string, unknown>): number {
  if (name === 'zotero_list_children' || name === 'zotero_get_annotations') {
    const parsed = parseKeyArguments(args, name === 'zotero_list_children' ? 'itemKey' : 'attachmentKey');
    return parsed.ok ? parsed.keys.length : 1;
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
  return 1;
}
