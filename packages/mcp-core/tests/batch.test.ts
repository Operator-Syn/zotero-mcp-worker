import { describe, expect, it } from 'vitest';
import {
  ANNOTATION_SCAN_PAGES,
  ATTACHMENT_LOOKUPS,
  FLAG_SEARCH_PAGES,
  MAX_ITEM_KEYS,
  NOTE_SCAN_PAGES,
  parseKeyArguments,
  TAG_RESOLVE_CALLS,
  toolReadUnits,
} from '../src/batch';

/**
 * The one place a call's size is decided. The tenant gate (apps/mcp) prices a request from these functions
 * before anything upstream is touched, and the tools read their keys through the same parser, so the charge
 * and the work cannot disagree. A hostile argument must come out as a refusal (priced at one) or as the exact
 * number of keys the tool will go on to fetch.
 */

const K = (n: number) => `ABCD${String(n).padStart(4, '0')}`;
const keys = (count: number) => Array.from({ length: count }, (_, i) => K(i));

describe('parseKeyArguments', () => {
  it('reads the single form as before, under its own name or a synonym', () => {
    expect(parseKeyArguments({ itemKey: ' ABCD2345 ' }, 'itemKey')).toEqual({
      ok: true,
      keys: ['ABCD2345'],
      duplicates: 0,
      batched: false,
    });
    expect(parseKeyArguments({ key: 'ABCD2345' }, 'attachmentKey')).toMatchObject({ ok: true, keys: ['ABCD2345'] });
    expect(parseKeyArguments({ attachmentKey: 'ABCD2345' }, 'itemKey')).toMatchObject({ ok: true });
  });

  it('keeps the old refusal sentence for a missing key', () => {
    const result = parseKeyArguments({}, 'itemKey');
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.message).toContain('"itemKey" is required and must be a non-empty string');
  });

  it('reads a list under any plural name', () => {
    for (const name of ['itemKeys', 'attachmentKeys', 'keys']) {
      expect(parseKeyArguments({ [name]: ['abcd2345', 'EFGH6789'] }, 'itemKey')).toEqual({
        ok: true,
        keys: ['ABCD2345', 'EFGH6789'],
        duplicates: 0,
        batched: true,
      });
    }
  });

  it('accepts exactly the bound and refuses one more', () => {
    expect(MAX_ITEM_KEYS).toBe(25);
    expect(parseKeyArguments({ itemKeys: keys(MAX_ITEM_KEYS) }, 'itemKey')).toMatchObject({ ok: true });
    const over = parseKeyArguments({ itemKeys: keys(MAX_ITEM_KEYS + 1) }, 'itemKey');
    expect(over).toMatchObject({ ok: false });
    if (!over.ok) expect(over.message).toContain('at most 25');
  });

  it('refuses a huge array by its length alone, never walking it', () => {
    // An element read would throw; the refusal must come from the length.
    const trap = new Proxy(new Array(5_000_000), {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) throw new Error('read an element');
        return Reflect.get(target, property, receiver);
      },
    });
    expect(parseKeyArguments({ itemKeys: trap }, 'itemKey')).toMatchObject({ ok: false });
    expect(toolReadUnits('zotero_list_children', { itemKeys: trap })).toBe(1);
  });

  it('collapses duplicates and says how many it dropped', () => {
    const result = parseKeyArguments({ itemKeys: ['ABCD2345', 'abcd2345', 'EFGH6789', 'ABCD2345'] }, 'itemKey');
    expect(result).toEqual({ ok: true, keys: ['ABCD2345', 'EFGH6789'], duplicates: 2, batched: true });
  });

  it.each([
    ['an empty list', { itemKeys: [] }],
    ['a string where a list belongs', { itemKeys: 'ABCD2345' }],
    ['an object', { itemKeys: { 0: 'ABCD2345' } }],
    ['a number in the list', { itemKeys: ['ABCD2345', 7] }],
    ['null in the list', { itemKeys: ['ABCD2345', null] }],
    ['a nested list', { itemKeys: [['ABCD2345']] }],
    ['an empty string', { itemKeys: ['ABCD2345', ' '] }],
    ['a key with a path in it', { itemKeys: ['../items/X'] }],
    ['a key that is too long', { itemKeys: ['ABCD2345EXTRA'] }],
  ])('refuses %s', (_label, args) => {
    expect(parseKeyArguments(args, 'itemKey')).toMatchObject({ ok: false });
  });

  it('refuses the single and the list form together, whichever names they use', () => {
    for (const args of [
      { itemKey: 'ABCD2345', itemKeys: ['EFGH6789'] },
      { key: 'ABCD2345', keys: ['EFGH6789'] },
      { attachmentKey: 'ABCD2345', itemKeys: ['EFGH6789'] },
      { itemKey: 5, itemKeys: ['EFGH6789'] },
    ]) {
      const result = parseKeyArguments(args, 'itemKey');
      expect(result).toMatchObject({ ok: false });
      if (!result.ok) expect(result.message).toContain('not both');
    }
  });

  it('refuses two list names at once', () => {
    expect(parseKeyArguments({ itemKeys: ['ABCD2345'], keys: ['EFGH6789'] }, 'itemKey')).toMatchObject({ ok: false });
  });
});

describe('toolReadUnits', () => {
  it('prices an ordinary call at one', () => {
    expect(toolReadUnits('zotero_get_item', { itemKey: 'ABCD2345' })).toBe(1);
    expect(toolReadUnits('zotero_tags', {})).toBe(1);
    expect(toolReadUnits('zotero_unknown', { itemKeys: keys(25) })).toBe(1);
  });

  it('prices a batched call per distinct key, two for annotations', () => {
    expect(toolReadUnits('zotero_list_children', { itemKeys: keys(25) })).toBe(25);
    expect(toolReadUnits('zotero_get_annotations', { attachmentKeys: keys(7) })).toBe(14);
    expect(toolReadUnits('zotero_get_annotations', { attachmentKey: 'ABCD2345' })).toBe(2);
    expect(toolReadUnits('zotero_list_children', { itemKey: 'ABCD2345' })).toBe(1);
  });

  it('charges a duplicate once, because the tool fetches it once', () => {
    expect(toolReadUnits('zotero_list_children', { itemKeys: Array.from({ length: 25 }, () => 'ABCD2345') })).toBe(1);
  });

  it('prices every refused form at one: the refusal does no upstream work', () => {
    for (const args of [
      { itemKeys: keys(26) },
      { itemKeys: [] },
      { itemKeys: ['ABCD2345', 7] },
      { itemKey: 'ABCD2345', itemKeys: keys(25) },
      {},
    ]) {
      expect(toolReadUnits('zotero_list_children', args)).toBe(1);
      expect(toolReadUnits('zotero_get_annotations', args)).toBe(1);
    }
  });

  it('never prices a call above the bound, whatever the input is', () => {
    for (const args of [{ itemKeys: keys(500) }, { itemKeys: 'x'.repeat(100_000) }, { itemKeys: {} }]) {
      expect(toolReadUnits('zotero_list_children', args)).toBeLessThanOrEqual(MAX_ITEM_KEYS);
    }
  });

  describe('zotero_search', () => {
    it('is one call plain', () => {
      expect(toolReadUnits('zotero_search', { q: 'rodio' })).toBe(1);
    });

    it('adds the resolving calls when a tag is given', () => {
      expect(toolReadUnits('zotero_search', { tag: 'to-read' })).toBe(1 + TAG_RESOLVE_CALLS);
    });

    it('is the scan pages when a flag is set', () => {
      expect(toolReadUnits('zotero_search', { hasNotes: true })).toBe(FLAG_SEARCH_PAGES + NOTE_SCAN_PAGES);
      expect(toolReadUnits('zotero_search', { hasAnnotations: true })).toBe(
        FLAG_SEARCH_PAGES + ANNOTATION_SCAN_PAGES + ATTACHMENT_LOOKUPS,
      );
      expect(toolReadUnits('zotero_search', { hasNotes: true, hasAnnotations: true })).toBe(
        FLAG_SEARCH_PAGES + NOTE_SCAN_PAGES + ANNOTATION_SCAN_PAGES + ATTACHMENT_LOOKUPS,
      );
    });

    it('multiplies the resolving calls by the pages a tag and a flag can both fetch', () => {
      expect(toolReadUnits('zotero_search', { tag: 'x', hasNotes: true })).toBe(
        FLAG_SEARCH_PAGES * (1 + TAG_RESOLVE_CALLS) + NOTE_SCAN_PAGES,
      );
    });

    it('prices only a literal true as a scan: anything else is refused by the tool before it fetches', () => {
      for (const value of ['true', 1, 'yes', {}, [], null, false]) {
        expect(toolReadUnits('zotero_search', { hasNotes: value, hasAnnotations: value })).toBe(1);
      }
    });

    it('prices a negated tag as a plain search, since it never resolves to a parent', () => {
      for (const tag of ['-foo', 'foo || -bar', ' -foo']) {
        expect(toolReadUnits('zotero_search', { tag }), tag).toBe(1);
      }
      expect(toolReadUnits('zotero_search', { tag: '-foo', hasNotes: true })).toBe(FLAG_SEARCH_PAGES + NOTE_SCAN_PAGES);
    });

    it('prices an escaped leading hyphen and an OR of positive tags as the resolving search', () => {
      expect(toolReadUnits('zotero_search', { tag: '\\-foo' })).toBe(1 + TAG_RESOLVE_CALLS);
      expect(toolReadUnits('zotero_search', { tag: 'a || b' })).toBe(1 + TAG_RESOLVE_CALLS);
    });

    it('treats a blank tag as no tag, as the tool does', () => {
      expect(toolReadUnits('zotero_search', { tag: '   ' })).toBe(1);
      expect(toolReadUnits('zotero_search', { tag: 7 })).toBe(1);
    });
  });
});
