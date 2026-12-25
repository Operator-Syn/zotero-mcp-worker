import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ITEM_KEYS } from '../src/batch';
import type { McpCoreEnv } from '../src/env';
import { findTool } from '../src/tools';
import { clearLibraryCache, clearReadPacing, READ_CONCURRENCY } from '../src/zotero';
import { type FakeItem, type FakeLibrary, installFakeLibrary, keyOf } from './helpers/fake-library';

/**
 * Batched `zotero_list_children` and `zotero_get_annotations` (issue #363): several keys in one call, the single
 * form unchanged, per-key failures kept beside the successes, concurrency and output bounded, and every refusal
 * made before anything upstream. Zotero is an in-memory fake behind `fetch`.
 */

const run = (name: string, args: Record<string, unknown>) => {
  const tool = findTool(name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.run(env as unknown as McpCoreEnv, args);
};

const text = async (name: string, args: Record<string, unknown>): Promise<string> => {
  const result = await run(name, args);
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

let delays: number[] = [];
let library: FakeLibrary;

beforeEach(() => {
  clearLibraryCache();
  clearReadPacing();
  delays = [];
  vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    queueMicrotask(fn);
    return 0;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const parent = (n: number): FakeItem => ({ key: keyOf('PAR', n), itemType: 'journalArticle', title: `Paper ${n}` });
const note = (n: number, owner: number, body = `note body ${n}`): FakeItem => ({
  key: keyOf('NOT', n),
  itemType: 'note',
  parentItem: keyOf('PAR', owner),
  note: `<p>${body}</p>`,
});
const pdf = (n: number, owner: number): FakeItem => ({
  key: keyOf('PDF', n),
  itemType: 'attachment',
  parentItem: keyOf('PAR', owner),
  filename: `paper-${n}.pdf`,
  contentType: 'application/pdf',
  linkMode: 'imported_file',
});
const highlight = (n: number, owner: number, text = `quote ${n}`): FakeItem => ({
  key: keyOf('ANN', n),
  itemType: 'annotation',
  parentItem: keyOf('PDF', owner),
  annotationText: text,
});

describe('zotero_list_children, batched', () => {
  it('lists several items in one call, one block per key, in the order given', async () => {
    library = installFakeLibrary([parent(1), parent(2), parent(3), pdf(1, 1), note(1, 2)]);

    const out = await text('zotero_list_children', { itemKeys: [keyOf('PAR', 1), keyOf('PAR', 2), keyOf('PAR', 3)] });

    expect(out).toContain('3 items asked about: 3 listed, 0 failed');
    const order = [keyOf('PAR', 1), keyOf('PAR', 2), keyOf('PAR', 3)].map((key) => out.indexOf(`== ${key} ==`));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).toContain('paper-1.pdf');
    expect(out).toContain('note body 1');
    expect(out).toContain(`${keyOf('PAR', 3)} has no child items`);
    expect(library.calls.filter((call) => call.path.endsWith('/children'))).toHaveLength(3);
  });

  it('answers the single form exactly as before', async () => {
    library = installFakeLibrary([parent(1), pdf(1, 1)]);
    const single = await text('zotero_list_children', { itemKey: keyOf('PAR', 1) });
    expect(single).toContain(`${keyOf('PAR', 1)} has 1 child item: 1 attachment, 0 notes.`);
    expect(single).not.toContain('==');
    expect(single).not.toContain('asked about');
  });

  it('keeps the successes when one key fails, and says which failed and why', async () => {
    library = installFakeLibrary([parent(1), pdf(1, 1)]);

    const out = await text('zotero_list_children', { itemKeys: [keyOf('PAR', 1), keyOf('MIS', 1)] });

    expect(out).toContain('2 items asked about: 1 listed, 1 failed');
    expect(out).toContain('paper-1.pdf');
    expect(out).toContain(`== ${keyOf('MIS', 1)} == FAILED: Zotero API 404 on GET /items/:key/children`);
  });

  it('is an error only when every key failed, and then still carries each key', async () => {
    library = installFakeLibrary([]);
    const message = await rejection(run('zotero_list_children', { itemKeys: [keyOf('MIS', 1), keyOf('MIS', 2)] }));
    expect(message).toContain('2 failed');
    expect(message).toContain(keyOf('MIS', 1));
    expect(message).toContain(keyOf('MIS', 2));
  });

  it('carries the upstream wait in the per-key error when Zotero keeps refusing one key', async () => {
    library = installFakeLibrary([parent(1), pdf(1, 1), parent(2)]);
    library.failing.set(`/items/${keyOf('PAR', 2)}/children`, { status: 429, headers: { 'Retry-After': '3' } });

    const out = await text('zotero_list_children', { itemKeys: [keyOf('PAR', 1), keyOf('PAR', 2)] });

    expect(out).toContain('1 listed, 1 failed');
    expect(out).toContain('asked for a wait of 3 seconds');
    expect(out).toContain('paper-1.pdf');
  });

  it('never has more than the read concurrency in flight, however many keys', async () => {
    const items = Array.from({ length: MAX_ITEM_KEYS }, (_, i) => parent(i + 1));
    library = installFakeLibrary(items, { slow: true });

    await run('zotero_list_children', { itemKeys: items.map((item) => item.key) });

    expect(library.calls.filter((call) => call.path.endsWith('/children'))).toHaveLength(MAX_ITEM_KEYS);
    expect(library.peak()).toBeLessThanOrEqual(READ_CONCURRENCY);
    expect(library.peak()).toBeGreaterThan(1);
  });

  it('fetches a repeated key once and says it dropped the repeats', async () => {
    library = installFakeLibrary([parent(1)]);

    const out = await text('zotero_list_children', {
      itemKeys: [keyOf('PAR', 1), keyOf('PAR', 1), keyOf('PAR', 1)],
    });

    expect(library.calls.filter((call) => call.path.endsWith('/children'))).toHaveLength(1);
    expect(out).toContain('2 repeated keys ignored');
  });

  it('bounds its output and names every key it left out', async () => {
    const owners = Array.from({ length: 10 }, (_, i) => parent(i + 1));
    const notes = owners.flatMap((_owner, index) =>
      Array.from({ length: 30 }, (_, n) => note(index * 30 + n, index + 1, 'x'.repeat(180))),
    );
    library = installFakeLibrary([...owners, ...notes]);

    const out = await text('zotero_list_children', { itemKeys: owners.map((owner) => owner.key) });

    expect(out.length).toBeLessThan(40_000);
    const left = /Left out to stay within the output size: ([A-Z0-9, ]+)\./.exec(out);
    expect(left).not.toBeNull();
    const named = (left?.[1] ?? '').split(', ');
    expect(named.length).toBeGreaterThan(0);
    for (const key of named) expect(out).not.toContain(`== ${key} ==`);
    const shown = owners.filter((owner) => out.includes(`== ${owner.key} ==`));
    expect(shown.length + named.length).toBe(owners.length);
    expect(out).toContain('call again with just those keys');
  });

  it.each([
    ['more than the bound', { itemKeys: Array.from({ length: MAX_ITEM_KEYS + 1 }, (_, i) => keyOf('PAR', i)) }],
    ['a non-string key', { itemKeys: [keyOf('PAR', 1), 5] }],
    ['an object for the list', { itemKeys: { length: 3 } }],
    ['an empty list', { itemKeys: [] }],
    ['both forms', { itemKey: keyOf('PAR', 1), itemKeys: [keyOf('PAR', 2)] }],
    ['a path-shaped key', { itemKeys: ['../trash/'] }],
  ])('refuses %s before any request', async (_label, args) => {
    library = installFakeLibrary([parent(1)]);
    await rejection(run('zotero_list_children', args));
    expect(library.calls).toHaveLength(0);
  });
});

describe('zotero_get_annotations, batched', () => {
  const fixture = () => [
    parent(1),
    pdf(1, 1),
    highlight(1, 1, 'first quote'),
    highlight(2, 1, 'second quote'),
    pdf(2, 1),
    parent(2),
    note(1, 2),
  ];

  it('reads several attachments in one call', async () => {
    library = installFakeLibrary(fixture());

    const out = await text('zotero_get_annotations', { attachmentKeys: [keyOf('PDF', 1), keyOf('PDF', 2)] });

    expect(out).toContain('2 attachments asked about: 2 listed, 0 failed');
    expect(out).toContain('2 annotations on PDF00001');
    expect(out).toContain('first quote');
    expect(out).toContain(`${keyOf('PDF', 2)} (paper-2.pdf) has no annotations`);
  });

  it('answers the single form exactly as before', async () => {
    library = installFakeLibrary(fixture());
    const out = await text('zotero_get_annotations', { attachmentKey: keyOf('PDF', 1) });
    expect(out).toContain('2 annotations on PDF00001 (paper-1.pdf).');
    expect(out).not.toContain('asked about');
  });

  it('reports a key that is not an attachment beside the ones that are', async () => {
    library = installFakeLibrary(fixture());

    const out = await text('zotero_get_annotations', { attachmentKeys: [keyOf('PDF', 1), keyOf('PAR', 2)] });

    expect(out).toContain('1 listed, 1 failed');
    expect(out).toContain('first quote');
    expect(out).toContain(`== ${keyOf('PAR', 2)} == FAILED:`);
    expect(out).toContain('not an attachment');
  });

  it('is bounded by the same key limit, concurrency and refusals', async () => {
    library = installFakeLibrary(fixture());
    await rejection(
      run('zotero_get_annotations', { attachmentKeys: Array.from({ length: 26 }, (_, i) => keyOf('PDF', i)) }),
    );
    await rejection(
      run('zotero_get_annotations', { attachmentKey: keyOf('PDF', 1), attachmentKeys: [keyOf('PDF', 2)] }),
    );
    expect(library.calls).toHaveLength(0);

    const many = Array.from({ length: MAX_ITEM_KEYS }, (_, i) => pdf(i + 1, 1));
    library = installFakeLibrary([parent(1), ...many], { slow: true });
    await run('zotero_get_annotations', { attachmentKeys: many.map((item) => item.key) });
    expect(library.peak()).toBeLessThanOrEqual(READ_CONCURRENCY);
  });
});
