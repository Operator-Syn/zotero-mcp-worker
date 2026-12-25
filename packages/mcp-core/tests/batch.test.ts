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
  it('prices a call that makes one request at one, and a name that is no tool at one', () => {
    expect(toolReadUnits('zotero_tags', {})).toBe(1);
    expect(toolReadUnits('zotero_collections', {})).toBe(1);
    expect(toolReadUnits('zotero_libraries', {})).toBe(1);
    expect(toolReadUnits('zotero_get_note', { noteKey: 'ABCD2345' })).toBe(1);
    expect(toolReadUnits('zotero_unknown', { itemKeys: keys(25) })).toBe(1);
  });

  it('prices a single-item call at the requests it makes in the worst case', () => {
    expect(toolReadUnits('zotero_get_item', { key: 'ABCD2345' })).toBe(3);
    expect(toolReadUnits('zotero_get_item', { itemKey: 'ABCD2345' })).toBe(3);
    expect(toolReadUnits('zotero_fulltext', { itemKey: 'ABCD2345' })).toBe(3);
    expect(toolReadUnits('zotero_download_pdf', { attachmentKey: 'ABCD2345' })).toBe(2);
    expect(toolReadUnits('zotero_pdf_pages', { attachmentKey: 'ABCD2345' })).toBe(2);
  });

  it('prices a single-item call whose key is missing at one: the refusal does no upstream work', () => {
    for (const name of ['zotero_get_item', 'zotero_fulltext', 'zotero_download_pdf', 'zotero_pdf_pages']) {
      expect(toolReadUnits(name, {}), name).toBe(1);
      expect(toolReadUnits(name, { key: '   ' }), name).toBe(1);
      expect(toolReadUnits(name, { key: 7 }), name).toBe(1);
    }
  });

  it('prices a citation per key given, one request each, and refuses a bad list at one', () => {
    expect(toolReadUnits('zotero_citation', { keys: keys(25) })).toBe(25);
    expect(toolReadUnits('zotero_citation', { keys: ['ABCD2345'] })).toBe(1);
    // The tool does not collapse repeats, so it fetches each entry and each is charged.
    expect(toolReadUnits('zotero_citation', { keys: Array.from({ length: 25 }, () => 'ABCD2345') })).toBe(25);
    for (const args of [{}, { keys: [] }, { keys: keys(26) }, { keys: 'ABCD2345' }, { keys: ['ABCD2345', ''] }]) {
      expect(toolReadUnits('zotero_citation', args), JSON.stringify(args).slice(0, 30)).toBe(1);
    }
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

/**
 * Writes are priced like reads (issue #372): one unit per request the handler can make, worst case, from the
 * arguments. An item write is one version read (unless the caller pinned the version) and one request per object, then
 * one read-back for the whole batch; a create is one POST of at most fifty objects and the read-back.
 */
describe('toolReadUnits for writes', () => {
  const fields = { title: 'T' };
  const updates = (count: number, version?: number) =>
    keys(count).map((key) => ({ key, fields, ...(version === undefined ? {} : { version }) }));

  it('prices an item create at the POST and the read-back, however many objects (at most 50) it carries', () => {
    expect(toolReadUnits('zotero_create_item', { items: [{ itemType: 'book' }] })).toBe(2);
    expect(
      toolReadUnits('zotero_create_item', { items: Array.from({ length: 50 }, () => ({ itemType: 'book' })) }),
    ).toBe(2);
  });

  it('prices an item update at two per object plus the read-back, one per object when the version is pinned', () => {
    expect(toolReadUnits('zotero_update_item', { items: updates(1) })).toBe(3);
    expect(toolReadUnits('zotero_update_item', { items: updates(50) })).toBe(101);
    expect(toolReadUnits('zotero_update_item', { items: updates(50, 4) })).toBe(51);
    expect(toolReadUnits('zotero_update_item', { items: [...updates(2, 4), ...updates(3).slice(2)] })).toBe(
      1 + 1 + 2 + 1,
    );
  });

  it('prices trash, restore and delete at two per key plus the read-back', () => {
    for (const name of ['zotero_trash_item', 'zotero_restore_item']) {
      expect(toolReadUnits(name, { keys: keys(1) }), name).toBe(3);
      expect(toolReadUnits(name, { keys: keys(50) }), name).toBe(101);
    }
    expect(toolReadUnits('zotero_delete_item', { keys: keys(50), confirm: keys(50).join(',') })).toBe(101);
    expect(toolReadUnits('zotero_delete_item', { keys: ['ABCD2345'], confirm: 'ABCD2345' })).toBe(3);
  });

  it('prices the collection writes at their requests: create 2, update 3, delete 3', () => {
    expect(toolReadUnits('zotero_create_collection', { name: 'Reading' })).toBe(2);
    expect(toolReadUnits('zotero_create_collection', { name: 'Reading', parentCollection: 'ABCD2345' })).toBe(2);
    expect(toolReadUnits('zotero_update_collection', { key: 'ABCD2345', name: 'N' })).toBe(3);
    expect(toolReadUnits('zotero_update_collection', { key: 'ABCD2345', parentCollection: 'EFGH6789' })).toBe(3);
    expect(toolReadUnits('zotero_delete_collection', { key: 'ABCD2345', confirm: 'ABCD2345' })).toBe(3);
  });

  it('prices a write the tool refuses before any request at one', () => {
    const refused: [string, Record<string, unknown>][] = [
      ['zotero_create_item', {}],
      ['zotero_create_item', { items: [] }],
      ['zotero_create_item', { items: Array.from({ length: 51 }, () => ({ itemType: 'book' })) }],
      ['zotero_create_item', { items: [{ title: 'no itemType' }] }],
      ['zotero_create_item', { items: [7] }],
      ['zotero_update_item', { items: updates(51) }],
      ['zotero_update_item', { items: [{ key: 'ABCD2345', fields: {} }] }],
      ['zotero_update_item', { items: [{ key: 'ABCD2345', fields, version: -1 }] }],
      ['zotero_update_item', { items: [...updates(1), ...updates(1)] }],
      ['zotero_trash_item', { keys: keys(51) }],
      ['zotero_trash_item', { keys: ['ABCD2345', 'ABCD2345'] }],
      ['zotero_restore_item', { keys: [] }],
      ['zotero_restore_item', { keys: ['ABCD2345', ''] }],
      ['zotero_delete_item', { keys: ['ABCD2345'] }],
      ['zotero_delete_item', { keys: ['ABCD2345'], confirm: 'WRONG' }],
      ['zotero_create_collection', {}],
      ['zotero_create_collection', { name: '  ' }],
      ['zotero_create_collection', { name: 'C', parentCollection: 7 }],
      ['zotero_update_collection', { key: 'ABCD2345' }],
      ['zotero_update_collection', { name: 'N' }],
      ['zotero_delete_collection', { key: 'ABCD2345', confirm: 'EFGH6789' }],
      ['zotero_delete_collection', { confirm: 'ABCD2345' }],
    ];
    for (const [name, args] of refused)
      expect(toolReadUnits(name, args), `${name} ${JSON.stringify(args).slice(0, 40)}`).toBe(1);
  });

  it('never prices a write above its bound, whatever shape the argument has', () => {
    const hostile = [
      Array.from({ length: 1_000_000 }, () => 'ABCD2345'),
      'x'.repeat(100_000),
      { length: 1_000_000_000 },
      { 0: 'a' },
      7,
      null,
      true,
    ];
    for (const value of hostile) {
      for (const args of [
        { items: value },
        { keys: value },
        { keys: value, confirm: 'x' },
        { name: value },
        { key: value },
      ]) {
        for (const name of [
          'zotero_create_item',
          'zotero_update_item',
          'zotero_trash_item',
          'zotero_restore_item',
          'zotero_delete_item',
          'zotero_create_collection',
          'zotero_update_collection',
          'zotero_delete_collection',
          'zotero_citation',
        ]) {
          expect(toolReadUnits(name, args), name).toBeLessThanOrEqual(101);
        }
      }
    }
  });
});
