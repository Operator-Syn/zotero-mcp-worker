import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toolReadUnits } from '../src/batch';
import type { McpCoreEnv } from '../src/env';
import { findTool, TOOLS } from '../src/tools';
import { clearLibraryCache, clearReadPacing } from '../src/zotero';
import { installFakeLibrary, keyOf } from './helpers/fake-library';

/**
 * Every tool, driven at its worst case against a fake Zotero, with every real request counted and compared with the
 * price the gate charges (issue #372). The rule is the owner's: one unit per upstream Zotero request a call can make,
 * worst case, decided from the arguments before anything upstream. This suite is what keeps a new tool, or one more
 * request in an old one, from drifting away from its price: it fails the moment a handler makes more requests than
 * `toolReadUnits` says, and it fails when a tool has no case here at all.
 *
 * What is counted, and what is not (stated once, applied to every tool):
 *  - Counted: every request to a library's own paths (`/groups/<id>/...`), reads, writes and the read-backs, on the
 *    first attempt. A retry after a 429, a 503 or a 412 is not charged (the owner's rule), and none is provoked here.
 *  - Not counted: the key's reach, `/keys/current` and `/users/<id>/groups`. They are one shared, cached lookup
 *    (60 s per credential) made by the gate for every call alike, not by a tool for its own work; this suite only
 *    asserts that they stay at two requests.
 *  - The page renderer is not Zotero. `zotero_pdf_pages` is charged its render weight by the host; its two Zotero
 *    requests (the record and the file) are what `toolReadUnits` says for it.
 */

const ZOTERO = 'api.zotero.org';
const PREFIX = '/groups/6767052';
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n% fixture\n%%EOF\n');

interface Seen {
  method: string;
  path: string;
}

/** The key's reach: asked once per credential and cached, so it belongs to no tool's price. */
const isReachLookup = (path: string) => path === '/keys/current' || /^\/users\/\d+\/groups$/.test(path);

/** An item as Zotero would answer it, by what its key says it is: ATTA… an attachment, NOTE… a note, else an article. */
function record(key: string): Record<string, unknown> {
  const itemType = key.startsWith('ATTA') ? 'attachment' : key.startsWith('NOTE') ? 'note' : 'journalArticle';
  const data: Record<string, unknown> = { key, version: 1, itemType, title: `Title ${key}`, collections: [] };
  if (itemType === 'attachment') {
    Object.assign(data, { filename: 'p.pdf', contentType: 'application/pdf', linkMode: 'imported_file' });
  }
  if (itemType === 'note') data.note = '<p>text</p>';
  if (itemType === 'journalArticle') data.collections = ['COLL0001'];
  return { key, version: 1, data, bib: '<div>Bib</div>', citation: '<span>(Cite)</span>' };
}

const list = (entries: unknown[]) => Response.json(entries, { headers: { 'Total-Results': String(entries.length) } });

/** A Zotero that answers every route the twenty tools use, and records what it was asked. */
function stubZotero(): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const method = init?.method ?? 'GET';
      if (url.hostname !== ZOTERO) {
        return Response.json({
          pageCount: 3,
          rendered: [{ page: 1, width: 1020, height: 1320, pngBase64: PNG_BASE64 }],
        });
      }
      const path = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : url.pathname;
      seen.push({ method, path });

      if (path === '/keys/current') {
        return Response.json({ userID: 1, username: 'u', access: { user: { library: true, write: true } } });
      }
      if (/^\/users\/\d+\/groups$/.test(path)) return Response.json([]);

      if (method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '[]')) as unknown[];
        const success = Object.fromEntries(body.map((_, i) => [String(i), keyOf('NEW', i + 1)]));
        return Response.json({ success, successful: {}, unchanged: {}, failed: {} });
      }
      if (method === 'PATCH' || method === 'DELETE') return new Response(null, { status: 204 });

      const asked = url.searchParams.get('itemKey') ?? url.searchParams.get('collectionKey');
      if (asked !== null) return list(asked.split(',').map(record));

      const children = /^\/items\/([A-Za-z0-9]{8})\/children$/.exec(path);
      if (children) {
        if (url.searchParams.get('itemType') === 'annotation') {
          return list([{ key: 'ANNO0001', version: 1, data: { key: 'ANNO0001', itemType: 'annotation' } }]);
        }
        return list([record('ATTA0001'), record('NOTE0001')]);
      }
      if (/\/fulltext$/.test(path)) return Response.json({ content: 'indexed text', indexedPages: 1, totalPages: 1 });
      if (/\/file$/.test(path)) return new Response(PDF_BYTES, { headers: { 'content-type': 'application/pdf' } });
      const one = /^\/items\/([A-Za-z0-9]{8})$/.exec(path);
      if (one) return Response.json(record(one[1] as string));
      if (path === '/collections') {
        return list([{ key: 'COLL0001', version: 1, data: { key: 'COLL0001', name: 'Reading' }, meta: {} }]);
      }
      if (/^\/collections\/[A-Za-z0-9]{8}$/.test(path)) {
        return Response.json({ key: 'COLL0001', version: 1, data: { key: 'COLL0001', name: 'Reading' } });
      }
      if (path === '/tags') return list([{ tag: 'a', meta: { numItems: 1 } }]);
      return new Response(`unrouted ${method} ${path}`, { status: 500 });
    }),
  );
  return seen;
}

const keysOf = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => keyOf(prefix, i + 1));
const MAX_KEYS = 25;
const MAX_WRITES = 50;

interface Case {
  tool: string;
  args: Record<string, unknown>;
  /** Library requests the worst case makes, to the request; absent when the drive is a ceiling test only. */
  requests?: number;
}

/**
 * The worst case of each tool, from its arguments. `requests` is what the handler really makes when the library
 * answers everything: the audit, written down. A case whose handler later makes one more request fails twice, here
 * and against the price.
 */
const CASES: Case[] = [
  { tool: 'zotero_get_item', args: { key: 'ITEM0001' }, requests: 3 },
  { tool: 'zotero_citation', args: { keys: keysOf('ITEM', MAX_KEYS) }, requests: MAX_KEYS },
  { tool: 'zotero_fulltext', args: { itemKey: 'ITEM0001' }, requests: 3 },
  { tool: 'zotero_collections', args: {}, requests: 1 },
  { tool: 'zotero_tags', args: {}, requests: 1 },
  { tool: 'zotero_libraries', args: {}, requests: 0 },
  {
    tool: 'zotero_create_item',
    args: { items: keysOf('ITEM', MAX_WRITES).map((k) => ({ itemType: 'book', title: k })) },
    requests: 2,
  },
  {
    tool: 'zotero_update_item',
    args: { items: keysOf('ITEM', MAX_WRITES).map((key) => ({ key, fields: { title: 'T' } })) },
    requests: 2 * MAX_WRITES + 1,
  },
  {
    tool: 'zotero_update_item',
    args: { items: keysOf('ITEM', MAX_WRITES).map((key) => ({ key, fields: { title: 'T' }, version: 1 })) },
    requests: MAX_WRITES + 1,
  },
  { tool: 'zotero_trash_item', args: { keys: keysOf('ITEM', MAX_WRITES) }, requests: 2 * MAX_WRITES + 1 },
  { tool: 'zotero_restore_item', args: { keys: keysOf('ITEM', MAX_WRITES) }, requests: 2 * MAX_WRITES + 1 },
  {
    tool: 'zotero_delete_item',
    args: { keys: keysOf('ITEM', MAX_WRITES), confirm: keysOf('ITEM', MAX_WRITES).join(',') },
    requests: 2 * MAX_WRITES + 1,
  },
  { tool: 'zotero_create_collection', args: { name: 'C', parentCollection: 'COLL0001' }, requests: 2 },
  { tool: 'zotero_update_collection', args: { key: 'COLL0001', name: 'N' }, requests: 3 },
  { tool: 'zotero_delete_collection', args: { key: 'COLL0001', confirm: 'COLL0001' }, requests: 3 },
  { tool: 'zotero_list_children', args: { itemKeys: keysOf('ITEM', MAX_KEYS) }, requests: MAX_KEYS },
  { tool: 'zotero_get_note', args: { noteKey: 'NOTE0001' }, requests: 1 },
  { tool: 'zotero_get_annotations', args: { attachmentKeys: keysOf('ATTA', MAX_KEYS) }, requests: 2 * MAX_KEYS },
  { tool: 'zotero_download_pdf', args: { attachmentKey: 'ATTA0001' }, requests: 2 },
  { tool: 'zotero_pdf_pages', args: { attachmentKey: 'ATTA0001' }, requests: 2 },
];

const bucket = () => (env as unknown as McpCoreEnv).PDF_BUCKET;

async function drive(name: string, args: Record<string, unknown>): Promise<void> {
  const tool = findTool(name);
  if (!tool) throw new Error(`no tool ${name}`);
  try {
    await tool.run(env as unknown as McpCoreEnv, args);
  } catch {
    // A report that says some object failed read-back is still a call that made its requests; the count is the test.
  }
}

beforeEach(async () => {
  clearLibraryCache();
  clearReadPacing();
  for (const prefix of ['pdfs/', 'tenants/']) {
    for (const object of (await bucket().list({ prefix })).objects) await bucket().delete(object.key);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('every tool is priced by the Zotero requests it can make', () => {
  it('has a worst case here for each of the twenty tools, and none for a tool that is gone', () => {
    const covered = new Set([...CASES.map((c) => c.tool), 'zotero_search']);
    expect([...covered].sort()).toEqual(TOOLS.map((tool) => tool.name).sort());
    expect(TOOLS).toHaveLength(20);
  });

  it.each(CASES.map((c) => [`${c.tool} ${JSON.stringify(c.args).slice(0, 40)}`, c] as const))(
    '%s makes no more requests than its price',
    async (_label, { tool, args, requests }) => {
      const seen = stubZotero();

      await drive(tool, args);

      const price = toolReadUnits(tool, args);
      const library = seen.filter((call) => !isReachLookup(call.path));
      expect(
        library.length,
        `${tool} made ${library.length} library requests against a price of ${price}`,
      ).toBeLessThanOrEqual(
        // The renderer's own cost is its weight, charged by the host; the price here is its Zotero requests.
        price,
      );
      // The drive reached the worst case it claims, so a passing price is not a passing fake that stopped early.
      expect(library).toHaveLength(requests ?? 0);
      expect(seen.length - library.length).toBeLessThanOrEqual(2);
    },
  );

  it('zotero_search at every bound stays within its price', async () => {
    const owners = Array.from({ length: 120 }, (_, i) => ({
      key: keyOf('PAR', i + 1),
      itemType: 'journalArticle',
    }));
    const attachments = owners.map((owner, i) => ({
      key: keyOf('PDF', i + 1),
      itemType: 'attachment',
      parentItem: owner.key,
    }));
    const annotations = Array.from({ length: 700 }, (_, i) => ({
      key: keyOf('ANN', i + 1),
      itemType: 'annotation',
      parentItem: keyOf('PDF', (i % 120) + 1),
    }));
    const notes = Array.from({ length: 700 }, (_, i) => ({
      key: keyOf('NOT', i + 1),
      itemType: 'note',
      parentItem: keyOf('PAR', (i % 120) + 1),
    }));
    for (const args of [
      {},
      { tag: 'x' },
      { hasNotes: true },
      { hasAnnotations: true },
      { hasNotes: true, hasAnnotations: true },
      { hasNotes: true, hasAnnotations: true, tag: 'x' },
    ]) {
      const library = installFakeLibrary([...owners, ...attachments, ...annotations, ...notes]);
      await drive('zotero_search', { ...args, limit: 1 });
      expect(library.calls.length, JSON.stringify(args)).toBeLessThanOrEqual(toolReadUnits('zotero_search', args));
      expect(library.calls.length, JSON.stringify(args)).toBeGreaterThan(0);
      vi.unstubAllGlobals();
    }
  });
});
