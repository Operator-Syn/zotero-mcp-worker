import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toolReadUnits } from '../src/batch';
import type { McpCoreEnv } from '../src/env';
import { findTool } from '../src/tools';
import { clearLibraryCache, clearReadPacing } from '../src/zotero';
import { type FakeItem, type FakeLibrary, installFakeLibrary, keyOf } from './helpers/fake-library';

/**
 * `zotero_search` after issue #363: a `start` offset with total and next-offset on every result, a `tag` filter that
 * finds the tags `zotero_tags` counts on child notes (Zotero's `/items/top` only filters the top-level items'
 * own tags), and `hasNotes` / `hasAnnotations` from library-wide itemType scans. Zotero is an in-memory fake.
 */

const run = async (args: Record<string, unknown>): Promise<string> => {
  const tool = findTool('zotero_search');
  if (!tool) throw new Error('no search tool');
  const result = await tool.run(env as unknown as McpCoreEnv, args);
  return typeof result === 'string' ? result : JSON.stringify(result);
};

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected a rejection');
}

let library: FakeLibrary;

beforeEach(() => {
  clearLibraryCache();
  clearReadPacing();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const paper = (n: number, extra: Partial<FakeItem> = {}): FakeItem => ({
  key: keyOf('PAR', n),
  itemType: 'journalArticle',
  title: `Paper ${n}`,
  ...extra,
});
const note = (n: number, owner: number, extra: Partial<FakeItem> = {}): FakeItem => ({
  key: keyOf('NOT', n),
  itemType: 'note',
  parentItem: keyOf('PAR', owner),
  note: '<p>text</p>',
  ...extra,
});
const pdf = (n: number, owner?: number): FakeItem => ({
  key: keyOf('PDF', n),
  itemType: 'attachment',
  ...(owner === undefined ? {} : { parentItem: keyOf('PAR', owner) }),
  filename: `p${n}.pdf`,
});
const highlight = (n: number, attachment: number, extra: Partial<FakeItem> = {}): FakeItem => ({
  key: keyOf('ANN', n),
  itemType: 'annotation',
  parentItem: keyOf('PDF', attachment),
  ...extra,
});

const upstream = (prefix: string) => library.calls.filter((call) => call.path.startsWith(prefix));
const papers = (count: number) => Array.from({ length: count }, (_, i) => paper(i + 1));

describe('start, total and next offset', () => {
  it('passes `start` to Zotero and reports the total and the next offset when more remain', async () => {
    library = installFakeLibrary(papers(40));

    const out = await run({ limit: 15, start: 15 });

    const [call] = upstream('/items/top');
    expect(call?.url.searchParams.get('start')).toBe('15');
    expect(call?.url.searchParams.get('limit')).toBe('15');
    expect(out).toContain('Showing 15 of 40 matching items (from offset 15).');
    expect(out).toContain('More remain: call again with start=30 for the next page.');
    expect(out).toContain(keyOf('PAR', 16));
    expect(out).not.toContain(keyOf('PAR', 15));
  });

  it('defaults to offset 0, and says the total even on the first page', async () => {
    library = installFakeLibrary(papers(40));
    const out = await run({ limit: 15 });
    expect(upstream('/items/top')[0]?.url.searchParams.has('start')).toBe(false);
    expect(out).toContain('Showing 15 of 40 matching items.');
    expect(out).toContain('start=15');
  });

  it('says there is no next page on the last one', async () => {
    library = installFakeLibrary(papers(40));
    const out = await run({ limit: 15, start: 30 });
    expect(out).toContain('Showing 10 of 40 matching items (from offset 30).');
    expect(out).toContain('That is the last page.');
    expect(out).not.toContain('More remain');
  });

  it('keeps the all-fit sentence, with the total, when everything came back', async () => {
    library = installFakeLibrary(papers(3));
    const out = await run({});
    expect(out).toContain('3 matching items.');
    expect(out).not.toContain('More remain');
  });

  it('explains an offset past the end instead of saying nothing matched', async () => {
    library = installFakeLibrary(papers(12));
    const out = await run({ start: 200 });
    expect(out).toContain('No items at offset 200');
    expect(out).toContain('12 in total');
  });

  it.each([-1, 'x', 10_000_000])('refuses start=%s', async (start) => {
    library = installFakeLibrary(papers(3));
    await rejection(run({ start }));
    expect(library.calls).toHaveLength(0);
  });
});

describe('the tag filter and tags on child notes', () => {
  it('queries every item, not just top-level ones, and shows the parent of a tagged child note', async () => {
    library = installFakeLibrary([
      paper(1),
      paper(2),
      note(1, 1, { tags: ['reading'] }),
      note(2, 2, { tags: ['other'] }),
    ]);

    const out = await run({ tag: 'reading' });

    expect(upstream('/items/top')).toHaveLength(0);
    const [first] = upstream('/items');
    expect(first?.path).toBe('/items');
    expect(first?.url.searchParams.get('tag')).toBe('reading');
    expect(out).toContain(`${keyOf('PAR', 1)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 2)} |`);
    expect(out).toContain('1 matching item');
    expect(out).toContain('carries the tag itself or has a child');
  });

  it('merges a tagged item and its tagged child note into one result', async () => {
    library = installFakeLibrary([
      paper(1, { tags: ['reading'] }),
      note(1, 1, { tags: ['reading'] }),
      paper(2, { tags: ['reading'] }),
    ]);

    const out = await run({ tag: 'reading' });

    expect(out.match(new RegExp(`${keyOf('PAR', 1)} \\|`, 'g'))).toHaveLength(1);
    expect(out).toContain(`${keyOf('PAR', 2)} |`);
    expect(out).toContain('3 items carry the tag');
  });

  it('reaches the item through an attachment when the tag sits on an annotation', async () => {
    library = installFakeLibrary([paper(1), pdf(1, 1), highlight(1, 1, { tags: ['quote'] })]);

    const out = await run({ tag: 'quote' });

    expect(out).toContain(`${keyOf('PAR', 1)} |`);
    expect(upstream('/items').filter((call) => call.url.searchParams.has('itemKey'))).toHaveLength(2);
  });

  it('resolves a whole page of parents with one lookup per level, never one per item', async () => {
    const items = [...papers(30), ...Array.from({ length: 30 }, (_, i) => note(i + 1, i + 1, { tags: ['t'] }))];
    library = installFakeLibrary(items);

    await run({ tag: 't', limit: 30 });

    expect(upstream('/items').filter((call) => call.url.searchParams.has('itemKey'))).toHaveLength(1);
  });

  it('is bounded by the calls the gate charges for it', async () => {
    const items = [paper(1), pdf(1, 1), highlight(1, 1, { tags: ['quote'] })];
    library = installFakeLibrary(items);
    await run({ tag: 'quote' });
    expect(library.calls.length).toBeLessThanOrEqual(toolReadUnits('zotero_search', { tag: 'quote' }));
  });

  it('searches the collection with its children when a collection is given', async () => {
    library = installFakeLibrary([paper(1, { collections: ['COLL0001'] }), note(1, 1, { tags: ['reading'] })]);

    const out = await run({ tag: 'reading', collection: 'COLL0001' });

    expect(upstream('/collections/COLL0001/items')[0]?.path).toBe('/collections/COLL0001/items');
    expect(out).toContain(`${keyOf('PAR', 1)} |`);
  });

  it('applies itemType to the items found, since the children are never of that type', async () => {
    library = installFakeLibrary([
      paper(1),
      { ...paper(2), itemType: 'book' },
      note(1, 1, { tags: ['t'] }),
      note(2, 2, { tags: ['t'] }),
    ]);

    const out = await run({ tag: 't', itemType: 'book' });

    expect(upstream('/items')[0]?.url.searchParams.has('itemType')).toBe(false);
    expect(out).toContain(`${keyOf('PAR', 2)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 1)} |`);
  });

  it('says so when a match belongs to a parent that cannot be read', async () => {
    library = installFakeLibrary([note(1, 9, { tags: ['t'] }), paper(1, { tags: ['t'] })]);
    const out = await run({ tag: 't' });
    expect(out).toContain(`${keyOf('PAR', 1)} |`);
    expect(out).toContain('1 match belongs to an item that could not be read');
  });

  it('still asks only for top-level items when no tag is given', async () => {
    library = installFakeLibrary([paper(1), note(1, 1, { tags: ['reading'] })]);
    await run({ q: 'Paper' });
    expect(upstream('/items/top')).toHaveLength(1);
    expect(upstream('/items').filter((call) => call.path === '/items')).toHaveLength(0);
  });

  it('pages the tag search by offset like any other', async () => {
    library = installFakeLibrary([
      ...papers(5),
      ...Array.from({ length: 5 }, (_, i) => note(i + 1, i + 1, { tags: ['t'] })),
    ]);
    const out = await run({ tag: 't', limit: 2, start: 2 });
    expect(upstream('/items')[0]?.url.searchParams.get('start')).toBe('2');
    expect(out).toContain('start=4');
  });
});

describe('Zotero tag and itemType syntax', () => {
  // A paper with the tag itself, one whose child note has it, and one with neither.
  const fixture = (): FakeItem[] => [
    paper(1, { tags: ['foo'] }),
    paper(2),
    note(1, 2, { tags: ['foo'] }),
    paper(3),
    paper(4, { tags: ['-foo'] }),
  ];

  it('keeps a negated tag on /items/top: Zotero filters the items own tags, and a child note must not match it', async () => {
    library = installFakeLibrary(fixture());

    const out = await run({ tag: '-foo' });

    expect(library.calls).toHaveLength(1);
    expect(library.calls[0]?.path).toBe('/items/top');
    expect(library.calls[0]?.url.searchParams.get('tag')).toBe('-foo');
    // Paper 2 has a note tagged foo but no foo of its own, so it is listed exactly as it was before this change.
    expect(out).toContain(`${keyOf('PAR', 2)} |`);
    expect(out).toContain(`${keyOf('PAR', 3)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 1)} |`);
    // The reader is told the scope of a negation, and the resolving sentence is not shown.
    expect(out).toContain('applies to the own tags of top-level items');
    expect(out).toContain('not considered');
    expect(out).not.toContain('carries the tag itself');
  });

  it('never fans a negation out to every note: nothing is looked up by key', async () => {
    library = installFakeLibrary([...Array.from({ length: 30 }, (_, i) => paper(i + 1)), note(1, 1, { tags: ['x'] })]);
    await run({ tag: '-foo', limit: 50 });
    expect(library.calls.filter((call) => call.url.searchParams.has('itemKey'))).toHaveLength(0);
    expect(library.calls.every((call) => call.path === '/items/top')).toBe(true);
  });

  it.each(['foo || -bar', 'foo||-bar', '-bar || foo', ' -foo'])(
    'treats %j as negated: any negated term keeps the old path',
    async (tag) => {
      library = installFakeLibrary(fixture());
      await run({ tag });
      expect(library.calls.map((call) => call.path)).toEqual(['/items/top']);
    },
  );

  it('sends a literal leading hyphen (\\-foo) through the resolving path and passes the escape to Zotero as written', async () => {
    library = installFakeLibrary([paper(1), note(1, 1, { tags: ['-foo'] }), paper(2, { tags: ['foo'] })]);

    const out = await run({ tag: '\\-foo' });

    expect(library.calls[0]?.path).toBe('/items');
    expect(library.calls[0]?.url.searchParams.get('tag')).toBe('\\-foo');
    expect(out).toContain(`${keyOf('PAR', 1)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 2)} |`);
    expect(out).toContain('carries the tag itself');
  });

  it('sends an OR of positive tags through the resolving path', async () => {
    library = installFakeLibrary([paper(1), note(1, 1, { tags: ['b'] }), paper(2, { tags: ['a'] }), paper(3)]);

    const out = await run({ tag: 'a || b' });

    expect(library.calls[0]?.path).toBe('/items');
    expect(out).toContain(`${keyOf('PAR', 1)} |`);
    expect(out).toContain(`${keyOf('PAR', 2)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 3)} |`);
  });

  describe('itemType combined with a tag', () => {
    const typed = (): FakeItem[] => [
      { ...paper(1), itemType: 'book' },
      { ...paper(2), itemType: 'journalArticle' },
      { ...paper(3), itemType: 'thesis' },
      note(1, 1, { tags: ['t'] }),
      note(2, 2, { tags: ['t'] }),
      note(3, 3, { tags: ['t'] }),
    ];

    it('accepts an OR of types', async () => {
      library = installFakeLibrary(typed());
      const out = await run({ tag: 't', itemType: 'book || journalArticle' });
      expect(out).toContain(`${keyOf('PAR', 1)} |`);
      expect(out).toContain(`${keyOf('PAR', 2)} |`);
      expect(out).not.toContain(`${keyOf('PAR', 3)} |`);
    });

    it('accepts a negated type', async () => {
      library = installFakeLibrary(typed());
      const out = await run({ tag: 't', itemType: '-book' });
      expect(out).not.toContain(`${keyOf('PAR', 1)} |`);
      expect(out).toContain(`${keyOf('PAR', 2)} |`);
      expect(out).toContain(`${keyOf('PAR', 3)} |`);
    });

    it('still filters by one type, and never sends the type upstream while the children are being matched', async () => {
      library = installFakeLibrary(typed());
      const out = await run({ tag: 't', itemType: 'thesis' });
      expect(library.calls[0]?.url.searchParams.has('itemType')).toBe(false);
      expect(out).toContain(`${keyOf('PAR', 3)} |`);
      expect(out).not.toContain(`${keyOf('PAR', 1)} |`);
    });

    it('sends the type to Zotero as written on the negated-tag path, where the items are asked for directly', async () => {
      library = installFakeLibrary(typed());
      const out = await run({ tag: '-x', itemType: 'book || thesis' });
      expect(library.calls).toHaveLength(1);
      expect(library.calls[0]?.url.searchParams.get('itemType')).toBe('book || thesis');
      expect(out).toContain(`${keyOf('PAR', 1)} |`);
      expect(out).toContain(`${keyOf('PAR', 3)} |`);
      expect(out).not.toContain(`${keyOf('PAR', 2)} |`);
    });

    it('works the same without a tag, where Zotero does the filtering', async () => {
      library = installFakeLibrary(typed());
      const out = await run({ itemType: 'book || journalArticle' });
      expect(library.calls[0]?.url.searchParams.get('itemType')).toBe('book || journalArticle');
      expect(out).toContain(`${keyOf('PAR', 2)} |`);
      expect(out).not.toContain(`${keyOf('PAR', 3)} |`);
    });
  });
});

describe('hasNotes and hasAnnotations', () => {
  it('keeps only items with a child note, from one library-wide note scan', async () => {
    library = installFakeLibrary([paper(1), paper(2), paper(3), note(1, 2), note(2, 2)]);

    const out = await run({ hasNotes: true });

    expect(out).toContain(`${keyOf('PAR', 2)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 1)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 3)} |`);
    expect(upstream('/items').filter((call) => call.url.searchParams.get('itemType') === 'note')).toHaveLength(1);
    expect(out).toContain('hasNotes');
    expect(out).not.toContain('was cut short');
  });

  it('never makes a request per item', async () => {
    library = installFakeLibrary([...papers(40), note(1, 5), note(2, 7)]);
    await run({ hasNotes: true, limit: 50 });
    expect(library.calls.filter((call) => /^\/items\/[A-Z0-9]{8}/.test(call.path))).toHaveLength(0);
  });

  it('finds annotated items through the attachments the annotations sit on', async () => {
    library = installFakeLibrary([paper(1), paper(2), pdf(1, 1), pdf(2, 2), highlight(1, 2), pdf(3)]);

    const out = await run({ hasAnnotations: true });

    expect(out).toContain(`${keyOf('PAR', 2)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 1)} |`);
    expect(upstream('/items').filter((call) => call.url.searchParams.get('itemType') === 'annotation')).toHaveLength(1);
    expect(upstream('/items').filter((call) => call.url.searchParams.has('itemKey'))).toHaveLength(1);
  });

  it('counts a standalone annotated PDF as itself', async () => {
    library = installFakeLibrary([paper(1), pdf(5), highlight(1, 5)]);
    const out = await run({ hasAnnotations: true });
    expect(out).toContain(`${keyOf('PDF', 5)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 1)} |`);
  });

  it('needs both when both are asked for', async () => {
    library = installFakeLibrary([
      paper(1),
      paper(2),
      paper(3),
      pdf(1, 1),
      pdf(2, 2),
      highlight(1, 1),
      highlight(2, 2),
      note(1, 2),
      note(2, 3),
    ]);
    const out = await run({ hasNotes: true, hasAnnotations: true });
    expect(out).toContain(`${keyOf('PAR', 2)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 1)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 3)} |`);
  });

  it('combines with the ordinary filters and the tag', async () => {
    library = installFakeLibrary([
      paper(1, { tags: ['a'] }),
      paper(2),
      paper(3, { tags: ['a'] }),
      note(1, 1),
      note(2, 2),
      note(3, 3, { tags: ['a'] }),
    ]);
    const out = await run({ hasNotes: true, tag: 'a' });
    expect(out).toContain(`${keyOf('PAR', 1)} |`);
    expect(out).toContain(`${keyOf('PAR', 3)} |`);
    expect(out).not.toContain(`${keyOf('PAR', 2)} |`);
  });

  it('ignores false, as if the flag were not given', async () => {
    library = installFakeLibrary(papers(3));
    const out = await run({ hasNotes: false, hasAnnotations: false });
    expect(out).toContain('3 matching items');
    expect(library.calls).toHaveLength(1);
  });

  it.each(['true', 1, 'yes', {}, []])('refuses %j before any request', async (value) => {
    library = installFakeLibrary(papers(3));
    expect(await rejection(run({ hasNotes: value }))).toContain('hasNotes');
    await rejection(run({ hasAnnotations: value }));
    expect(library.calls).toHaveLength(0);
  });

  it('pages the filtered results, and the next offset resumes after the last one shown', async () => {
    const owners = papers(30);
    library = installFakeLibrary([...owners, ...owners.map((_, i) => note(i + 1, i + 1))]);

    const first = await run({ hasNotes: true, limit: 5, sort: 'title', direction: 'asc' });
    const next = /start=(\d+)/.exec(first)?.[1];
    expect(next).toBeDefined();
    expect(Number(next)).toBe(5);

    const second = await run({ hasNotes: true, limit: 5, start: Number(next), sort: 'title', direction: 'asc' });
    expect(second).toContain(keyOf('PAR', 6));
    expect(second).not.toContain(`${keyOf('PAR', 5)} |`);
  });

  it('says plainly when the scan was cut short, and what that means for the answer', async () => {
    // 700 notes and the scan reads at most 5 pages of 100.
    const owners = papers(3);
    const notes = Array.from({ length: 700 }, (_, i) => note(i + 1, 1));
    library = installFakeLibrary([...owners, ...notes]);

    const out = await run({ hasNotes: true });

    expect(upstream('/items').filter((call) => call.url.searchParams.get('itemType') === 'note')).toHaveLength(5);
    expect(out).toContain('The note scan was cut short');
    expect(out).toContain('700 notes');
    expect(out).toContain('may be missing');
  });

  it('stays within the calls the gate charges for it, even when everything is as large as it can be', async () => {
    const owners = papers(120);
    const attachments = owners.map((_owner, i) => pdf(i + 1, i + 1));
    const annotations = Array.from({ length: 700 }, (_, i) => highlight(i + 1, (i % 120) + 1));
    const notes = Array.from({ length: 700 }, (_, i) => note(i + 1, (i % 120) + 1));
    for (const args of [
      { hasNotes: true },
      { hasAnnotations: true },
      { hasNotes: true, hasAnnotations: true },
      { hasNotes: true, hasAnnotations: true, tag: 'x' },
    ]) {
      library = installFakeLibrary([...owners, ...attachments, ...annotations, ...notes]);
      await run({ ...args, limit: 1 });
      expect(library.calls.length).toBeLessThanOrEqual(toolReadUnits('zotero_search', args));
    }
  });
});
