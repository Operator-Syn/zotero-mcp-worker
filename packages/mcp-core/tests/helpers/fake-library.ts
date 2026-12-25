import { vi } from 'vitest';

/**
 * A small in-memory Zotero library behind the global `fetch`, for the tests that need Zotero's real query
 * semantics rather than one canned answer per URL: `/items` is every item, `/items/top` only the top-level ones,
 * `tag`, `itemType`, `itemKey`, `start` and `limit` filter and page, and `Total-Results` is the filtered count.
 * Every request is recorded. Nothing here reaches the network.
 */

export interface FakeItem {
  key: string;
  itemType: string;
  parentItem?: string;
  title?: string;
  tags?: string[];
  note?: string;
  filename?: string;
  contentType?: string;
  linkMode?: string;
  collections?: string[];
  annotationText?: string;
}

export interface FakeCall {
  url: URL;
  /** Path below the library prefix, e.g. `/items/top`. */
  path: string;
}

export interface FakeLibrary {
  calls: FakeCall[];
  /** Paths (below the library prefix) that answer with the given status instead of data. */
  failing: Map<string, { status: number; headers?: Record<string, string> }>;
  /** Peak number of requests in flight at once. */
  peak: () => number;
}

const PREFIX = '/groups/6767052';

function record(item: FakeItem) {
  const data: Record<string, unknown> = {
    key: item.key,
    itemType: item.itemType,
    title: item.title,
    parentItem: item.parentItem,
    tags: (item.tags ?? []).map((tag) => ({ tag })),
    collections: item.collections ?? [],
    note: item.note,
    filename: item.filename,
    contentType: item.contentType,
    linkMode: item.linkMode,
  };
  if (item.itemType === 'annotation') {
    data.annotationType = 'highlight';
    data.annotationText = item.annotationText ?? 'quoted';
    data.annotationColor = '#ffd400';
    data.annotationPageLabel = '1';
  }
  return { key: item.key, version: 1, data };
}

/** Install the fake as global `fetch`; call `vi.unstubAllGlobals()` to remove it. */
export function installFakeLibrary(items: FakeItem[], options: { slow?: boolean } = {}): FakeLibrary {
  const library: FakeLibrary = {
    calls: [],
    failing: new Map(),
    peak: () => peak,
  };
  let live = 0;
  let peak = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const path = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : url.pathname;
      library.calls.push({ url, path });
      live += 1;
      peak = Math.max(peak, live);
      try {
        if (options.slow) await new Promise((resolve) => setTimeout(resolve, 0));
        const failure = library.failing.get(path);
        if (failure) return new Response('refused', { status: failure.status, headers: failure.headers });
        return answer(items, url, path);
      } finally {
        live -= 1;
      }
    }),
  );
  return library;
}

function answer(items: FakeItem[], url: URL, path: string): Response {
  const params = url.searchParams;

  const single = /^\/items\/([A-Z0-9]{8})$/.exec(path);
  if (single) {
    const found = items.find((item) => item.key === single[1]);
    return found ? Response.json(record(found)) : new Response('missing', { status: 404 });
  }

  const children = /^\/items\/([A-Z0-9]{8})\/children$/.exec(path);
  if (children) {
    if (!items.some((item) => item.key === children[1])) return new Response('missing', { status: 404 });
    return page(
      items.filter((item) => item.parentItem === children[1]),
      params,
    );
  }

  const collection = /^\/collections\/([A-Z0-9]{8})\/items(\/top)?$/.exec(path);
  if (collection) {
    const inCollection = items.filter((item) => item.collections?.includes(collection[1] as string));
    const withChildren = collection[2] ? inCollection : [...inCollection, ...items.filter((i) => hasAncestorIn(i))];
    return page(
      withChildren.filter((item) => (collection[2] ? !item.parentItem : true)),
      params,
    );

    function hasAncestorIn(item: FakeItem): boolean {
      let current: FakeItem | undefined = item;
      while (current?.parentItem) {
        const parentKey: string = current.parentItem;
        current = items.find((candidate) => candidate.key === parentKey);
        if (current?.collections?.includes(collection?.[1] as string)) return true;
      }
      return false;
    }
  }

  if (path === '/items/top')
    return page(
      items.filter((item) => !item.parentItem),
      params,
    );
  if (path === '/items') return page(items, params);
  return new Response(`unrouted ${path}`, { status: 500 });
}

/**
 * Zotero's boolean search syntax for `tag` and `itemType` (https://www.zotero.org/support/dev/web_api/v3/basics):
 * `a || b` is OR, a leading `-` negates a term and a leading `\-` is a literal hyphen. A value matches when it is
 * one of the positive terms (or there are none) and none of the negated ones.
 */
function matchesSyntax(values: string[], expression: string): boolean {
  const positive: string[] = [];
  const negative: string[] = [];
  for (const raw of expression.split('||')) {
    const term = raw.trim();
    if (term.startsWith('\\-')) positive.push(term.slice(1));
    else if (term.startsWith('-')) negative.push(term.slice(1));
    else positive.push(term);
  }
  const hit = positive.length === 0 || positive.some((term) => values.includes(term));
  return hit && !negative.some((term) => values.includes(term));
}

function page(source: FakeItem[], params: URLSearchParams): Response {
  let matched = source;
  const tag = params.get('tag');
  if (tag) matched = matched.filter((item) => matchesSyntax(item.tags ?? [], tag));
  const itemType = params.get('itemType');
  if (itemType) matched = matched.filter((item) => matchesSyntax([item.itemType], itemType));
  const keys = params.get('itemKey');
  if (keys) {
    const wanted = new Set(keys.split(','));
    if (wanted.size > 50) return new Response('too many keys', { status: 400 });
    matched = matched.filter((item) => wanted.has(item.key));
  }
  const start = Number(params.get('start') ?? 0);
  const limit = Number(params.get('limit') ?? 25);
  const slice = matched.slice(start, start + limit);
  return Response.json(slice.map(record), { headers: { 'Total-Results': String(matched.length) } });
}

/** Eight-character keys that are valid for the key parser and unique per index. */
export const keyOf = (prefix: string, index: number): string =>
  `${prefix}${String(index).padStart(8 - prefix.length, '0')}`;
