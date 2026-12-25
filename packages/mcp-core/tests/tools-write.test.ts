import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpCoreEnv } from '../src/env';
import { asText, findTool, TOOLS } from '../src/tools';
import { clearLibraryCache, type ZoteroAccess } from '../src/zotero';

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

let calls: Call[] = [];

/** Stub global fetch; `handler` answers each recorded call. */
function stubFetch(handler: (call: Call) => Response): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const call: Call = {
        method: init?.method ?? 'GET',
        url: new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url),
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      return handler(call);
    }),
  );
}

const WRITE_TOOLS = [
  'zotero_create_item',
  'zotero_update_item',
  'zotero_trash_item',
  'zotero_restore_item',
  'zotero_delete_item',
  'zotero_create_collection',
  'zotero_update_collection',
  'zotero_delete_collection',
];

/** Minimal valid arguments for each write tool (confirm deliberately correct). */
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  zotero_create_item: { items: [{ itemType: 'book', title: 'T' }] },
  zotero_update_item: { items: [{ key: 'AAAA1111', fields: { title: 'T' } }] },
  zotero_trash_item: { keys: ['AAAA1111'] },
  zotero_restore_item: { keys: ['AAAA1111'] },
  zotero_delete_item: { keys: ['AAAA1111'], confirm: 'AAAA1111' },
  zotero_create_collection: { name: 'C' },
  zotero_update_collection: { key: 'COLL1111', name: 'N' },
  zotero_delete_collection: { key: 'COLL1111', confirm: 'COLL1111' },
};

function tool(name: string) {
  const found = findTool(name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

const run = async (name: string, args: Record<string, unknown>, e: McpCoreEnv = env) =>
  asText(await tool(name).run(e, args));

/** Asserts rejection and returns the message. */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the tool to reject, but it resolved');
}

const item = (key: string, data: Record<string, unknown> = {}) => ({ key, version: 5, data: { key, ...data } });
const list = (...entries: unknown[]) =>
  Response.json(entries, { headers: { 'Total-Results': String(entries.length) } });
const noContent = () => new Response(null, { status: 204 });

const isReadBack = (call: Call, kind = 'items') =>
  call.method === 'GET' && call.url.pathname.endsWith(`/${kind}`) && call.url.searchParams.has('includeTrashed');

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  calls = [];
  clearLibraryCache();
});

describe('catalogue', () => {
  it('lists the six original reads, then zotero_libraries, then the eight write tools, then the item-detail and PDF reads', () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      'zotero_search',
      'zotero_get_item',
      'zotero_citation',
      'zotero_fulltext',
      'zotero_collections',
      'zotero_tags',
      'zotero_libraries',
      ...WRITE_TOOLS,
      'zotero_list_children',
      'zotero_get_note',
      'zotero_get_annotations',
      'zotero_download_pdf',
      'zotero_pdf_pages',
    ]);
  });

  it('every tool except zotero_libraries declares an optional string `library`', () => {
    expect(TOOLS).toHaveLength(20);
    for (const t of TOOLS) {
      const schema = t.inputSchema as { properties: Record<string, { type?: string }>; required?: string[] };
      if (t.name === 'zotero_libraries') {
        expect(Object.keys(schema.properties), t.name).toEqual([]);
        continue;
      }
      expect(schema.properties.library?.type, t.name).toBe('string');
      expect(schema.required ?? [], t.name).not.toContain('library');
    }
  });

  it('zotero_libraries carries the read-only hints', () => {
    expect(tool('zotero_libraries').annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it('declares the specified hints', () => {
    const hints = (name: string) => {
      const { readOnlyHint, destructiveHint, idempotentHint, openWorldHint } = tool(name).annotations;
      return { readOnlyHint, destructiveHint, idempotentHint, openWorldHint };
    };
    const base = { readOnlyHint: false, openWorldHint: false };
    expect(hints('zotero_create_item')).toEqual({ ...base, destructiveHint: false, idempotentHint: false });
    expect(hints('zotero_update_item')).toEqual({ ...base, destructiveHint: true, idempotentHint: true });
    expect(hints('zotero_trash_item')).toEqual({ ...base, destructiveHint: true, idempotentHint: true });
    expect(hints('zotero_restore_item')).toEqual({ ...base, destructiveHint: false, idempotentHint: true });
    expect(hints('zotero_delete_item')).toEqual({ ...base, destructiveHint: true, idempotentHint: false });
    expect(hints('zotero_create_collection').destructiveHint).toBe(false);
    expect(hints('zotero_update_collection').destructiveHint).toBe(true);
    expect(hints('zotero_delete_collection').destructiveHint).toBe(true);
  });
});

describe('writes disabled', () => {
  for (const name of WRITE_TOOLS) {
    it(`${name} refuses and makes no request`, async () => {
      stubFetch(() => Response.json({}));
      const off = { ...env, ZOTERO_WRITE_ENABLED: 'false' } as unknown as McpCoreEnv;
      const message = await rejection(run(name, VALID_ARGS[name] ?? {}, off));
      expect(message).toContain('ZOTERO_WRITE_ENABLED=false');
      expect(calls).toHaveLength(0);
    });
  }
});

describe('permanent delete needs an exact confirm', () => {
  it('zotero_delete_item refuses a mismatch, names the expected value, and makes no request', async () => {
    stubFetch(() => Response.json({}));
    const message = await rejection(run('zotero_delete_item', { keys: ['AAAA1111', 'BBBB2222'], confirm: 'AAAA1111' }));
    expect(message).toContain('Refused');
    expect(message).toContain('"AAAA1111,BBBB2222"');
    expect(calls).toHaveLength(0);
  });

  it('zotero_delete_item refuses a missing confirm', async () => {
    stubFetch(() => Response.json({}));
    expect(await rejection(run('zotero_delete_item', { keys: ['AAAA1111'] }))).toContain('"AAAA1111"');
    expect(calls).toHaveLength(0);
  });

  it('zotero_delete_collection refuses a mismatch, names the expected value, and makes no request', async () => {
    stubFetch(() => Response.json({}));
    const message = await rejection(run('zotero_delete_collection', { key: 'COLL1111', confirm: 'coll1111' }));
    expect(message).toContain('Refused');
    expect(message).toContain('"COLL1111"');
    expect(calls).toHaveLength(0);
  });

  it('deletes items with DELETE and confirms they are gone on read-back', async () => {
    stubFetch((call) => {
      if (call.method === 'DELETE') return noContent();
      if (isReadBack(call)) return list(); // nothing left
      return Response.json({ key: 'AAAA1111', version: 9 }); // version read
    });
    const text = await run('zotero_delete_item', { keys: ['AAAA1111'], confirm: 'AAAA1111' });
    expect(text).toContain('1 succeeded, 0 failed');
    const del = calls.find((c) => c.method === 'DELETE');
    expect(del?.url.pathname).toMatch(/\/items\/AAAA1111$/);
    expect(del?.headers.get('If-Unmodified-Since-Version')).toBe('9');
    expect(calls.filter((c) => isReadBack(c))).toHaveLength(1);
  });

  it('reports a delete that read-back still finds as a failure', async () => {
    stubFetch((call) => {
      if (call.method === 'DELETE') return noContent();
      if (isReadBack(call)) return list(item('AAAA1111'));
      return Response.json({ key: 'AAAA1111', version: 9 });
    });
    const message = await rejection(run('zotero_delete_item', { keys: ['AAAA1111'], confirm: 'AAAA1111' }));
    expect(message).toContain('0 succeeded, 1 failed');
    expect(message).toContain('still present');
  });

  it('deletes a collection when confirmed and reads it back', async () => {
    stubFetch((call) => {
      if (call.method === 'DELETE') return noContent();
      if (isReadBack(call, 'collections')) return list();
      return Response.json({ key: 'COLL1111', version: 3 });
    });
    const text = await run('zotero_delete_collection', { key: 'COLL1111', confirm: 'COLL1111' });
    expect(text).toContain('deleted COLL1111');
    expect(calls.some((c) => c.method === 'DELETE' && c.url.pathname.endsWith('/collections/COLL1111'))).toBe(true);
  });
});

describe('create', () => {
  it('POSTs the items array and reports the created keys, after a read-back', async () => {
    stubFetch((call) => {
      if (call.method === 'POST') {
        return Response.json({ successful: {}, success: { '0': 'NEWKEY01', '1': 'NEWKEY02' }, failed: {} });
      }
      return list(
        item('NEWKEY01', { itemType: 'book', title: 'One' }),
        item('NEWKEY02', {
          itemType: 'journalArticle',
          title: 'Two',
          creators: [{ creatorType: 'author', name: 'X' }],
        }),
      );
    });
    const text = await run('zotero_create_item', {
      items: [
        { itemType: 'book', title: 'One' },
        { itemType: 'journalArticle', fields: { title: 'Two' }, creators: [{ creatorType: 'author', name: 'X' }] },
      ],
    });

    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url.pathname).toMatch(/\/items$/);
    expect(post?.body).toEqual([
      { itemType: 'book', title: 'One' },
      { itemType: 'journalArticle', title: 'Two', creators: [{ creatorType: 'author', name: 'X' }] },
    ]);
    expect(text.split('\n')[0]).toBe('Created: 2 succeeded, 0 failed.');
    expect(text).toContain('created NEWKEY01');
    expect(text).toContain('created NEWKEY02');

    const reads = calls.filter((c) => isReadBack(c));
    expect(reads).toHaveLength(1);
    expect(reads[0]?.url.searchParams.get('itemKey')).toBe('NEWKEY01,NEWKEY02');
    expect(reads[0]?.url.searchParams.get('includeTrashed')).toBe('1');
  });

  it('reports a 2xx create that is missing on read-back as a failure', async () => {
    stubFetch((call) =>
      call.method === 'POST' ? Response.json({ success: { '0': 'NEWKEY01' }, failed: {} }) : list(),
    );
    const message = await rejection(run('zotero_create_item', { items: [{ itemType: 'book', title: 'One' }] }));
    expect(message).toContain('0 succeeded, 1 failed');
    expect(message).toContain('NEWKEY01');
    expect(message).toContain('not found on read-back');
  });

  it('reports per-object failures from Zotero with their detail', async () => {
    stubFetch((call) =>
      call.method === 'POST'
        ? Response.json({
            success: { '0': 'NEWKEY01' },
            failed: { '1': { code: 400, message: "'bogus' is not a valid item type" } },
          })
        : list(item('NEWKEY01', { itemType: 'book' })),
    );
    const message = await rejection(
      run('zotero_create_item', { items: [{ itemType: 'book' }, { itemType: 'bogus' }] }),
    );
    expect(message).toContain('1 succeeded, 1 failed');
    expect(message).toContain("items[1]: 'bogus' is not a valid item type");
  });

  it('sends a fresh 32-hex write token on each create, so two identical calls do not collide', async () => {
    let posts = 0;
    stubFetch((call) => {
      if (call.method === 'POST') {
        posts += 1;
        return Response.json({ success: { '0': `NEWKEY0${posts}` }, failed: {} });
      }
      return list(item(call.url.searchParams.get('itemKey') ?? '', { itemType: 'book', title: 'T' }));
    });
    await run('zotero_create_item', { items: [{ itemType: 'book', title: 'T' }] });
    await run('zotero_create_item', { items: [{ itemType: 'book', title: 'T' }] });
    const tokens = calls.filter((c) => c.method === 'POST').map((c) => c.headers.get('Zotero-Write-Token'));
    expect(tokens).toHaveLength(2);
    for (const token of tokens) expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(tokens[0]).not.toBe(tokens[1]);
  });

  it('uses a caller-supplied write token verbatim', async () => {
    stubFetch((call) =>
      call.method === 'POST'
        ? Response.json({ success: { '0': 'NEWKEY01' }, failed: {} })
        : list(item('NEWKEY01', { itemType: 'book', title: 'T' })),
    );
    await run('zotero_create_item', {
      items: [{ itemType: 'book', title: 'T' }],
      write_token: '0123456789abcdef0123456789abcdef',
    });
    expect(calls.find((c) => c.method === 'POST')?.headers.get('Zotero-Write-Token')).toBe(
      '0123456789abcdef0123456789abcdef',
    );
  });

  it('reports a replayed write token as already applied, with no key and no read-back', async () => {
    stubFetch(() => new Response('Write token already used', { status: 412 }));
    const message = await rejection(
      run('zotero_create_item', {
        items: [{ itemType: 'book', title: 'T' }],
        write_token: '0123456789abcdef0123456789abcdef',
      }),
    );
    expect(message).toContain('0 succeeded, 1 failed');
    expect(message).toContain('items[0]');
    expect(message).toContain('already exists');
    expect(message).toContain('search the library');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(calls.filter((c) => isReadBack(c))).toHaveLength(0);
  });
});

describe('update', () => {
  it('sends a supplied version as If-Unmodified-Since-Version without fetching one first', async () => {
    stubFetch((call) => (call.method === 'PATCH' ? noContent() : list(item('AAAA1111', { title: 'New' }))));
    const text = await run('zotero_update_item', {
      items: [{ key: 'AAAA1111', fields: { title: 'New' }, version: 42 }],
    });
    expect(text).toContain('updated AAAA1111');
    expect(calls[0]?.method).toBe('PATCH');
    expect(calls[0]?.headers.get('If-Unmodified-Since-Version')).toBe('42');
    expect(calls[0]?.body).toEqual({ title: 'New' });
  });

  it('fetches the version first when none is supplied', async () => {
    stubFetch((call) => {
      if (call.method === 'PATCH') return noContent();
      if (isReadBack(call)) return list(item('AAAA1111', { title: 'New' }));
      return Response.json({ key: 'AAAA1111', version: 17 });
    });
    await run('zotero_update_item', { items: [{ key: 'AAAA1111', fields: { title: 'New' } }] });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PATCH', 'GET']);
    expect(calls[0]?.url.pathname).toMatch(/\/items\/AAAA1111$/);
    expect(calls[1]?.headers.get('If-Unmodified-Since-Version')).toBe('17');
  });

  it('turns a stale read-back into a reported failure even though PATCH returned 204', async () => {
    stubFetch((call) =>
      call.method === 'PATCH' ? noContent() : list(item('AAAA1111', { title: 'Old', date: '2020' })),
    );
    const message = await rejection(
      run('zotero_update_item', {
        items: [{ key: 'AAAA1111', version: 1, fields: { title: 'New', date: '2020' } }],
      }),
    );
    expect(message).toContain('0 succeeded, 1 failed');
    expect(message).toContain('AAAA1111');
    expect(message).toContain('title');
    expect(message).not.toContain('date,');
  });

  it('surfaces a version conflict with the Zotero detail and does not read back what failed', async () => {
    stubFetch((call) => {
      if (call.method === 'PATCH')
        return new Response('Item has been modified since specified version', { status: 412 });
      return list();
    });
    const message = await rejection(
      run('zotero_update_item', { items: [{ key: 'AAAA1111', version: 1, fields: { title: 'x' } }] }),
    );
    expect(message).toContain('AAAA1111: 412');
    expect(message).toContain('modified since');
    expect(calls.filter((c) => isReadBack(c))).toHaveLength(0);
  });
});

describe('trash, restore and the read-back', () => {
  it('trash PATCHes {"deleted":1} and never issues DELETE', async () => {
    stubFetch((call) => {
      if (call.method === 'PATCH') return noContent();
      if (isReadBack(call)) return list(item('AAAA1111', { deleted: 1 }));
      return Response.json({ key: 'AAAA1111', version: 4 });
    });
    const text = await run('zotero_trash_item', { keys: ['AAAA1111'] });
    expect(text).toContain('trashed AAAA1111');
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.body).toEqual({ deleted: 1 });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('delete issues DELETE, not a PATCH', async () => {
    stubFetch((call) => {
      if (call.method === 'DELETE') return noContent();
      if (isReadBack(call)) return list();
      return Response.json({ key: 'AAAA1111', version: 4 });
    });
    await run('zotero_delete_item', { keys: ['AAAA1111'], confirm: 'AAAA1111' });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('a trash that read-back shows is not in the trash is a reported failure', async () => {
    stubFetch((call) => {
      if (call.method === 'PATCH') return noContent();
      if (isReadBack(call)) return list(item('AAAA1111'));
      return Response.json({ key: 'AAAA1111', version: 4 });
    });
    const message = await rejection(run('zotero_trash_item', { keys: ['AAAA1111'] }));
    expect(message).toContain('0 succeeded, 1 failed');
    expect(message).toContain('not in the trash');
  });

  it('restore PATCHes {"deleted":0} and checks the item left the trash', async () => {
    stubFetch((call) => {
      if (call.method === 'PATCH') return noContent();
      if (isReadBack(call)) return list(item('AAAA1111'));
      return Response.json({ key: 'AAAA1111', version: 4 });
    });
    const text = await run('zotero_restore_item', { keys: ['AAAA1111'] });
    expect(text).toContain('restored AAAA1111');
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ deleted: 0 });
  });

  it('a restore that read-back shows is still trashed is a reported failure', async () => {
    stubFetch((call) => {
      if (call.method === 'PATCH') return noContent();
      if (isReadBack(call)) return list(item('AAAA1111', { deleted: 1 }));
      return Response.json({ key: 'AAAA1111', version: 4 });
    });
    expect(await rejection(run('zotero_restore_item', { keys: ['AAAA1111'] }))).toContain('still in the trash');
  });

  it('a failed read-back request makes the write unverified, hence a failure', async () => {
    stubFetch((call) => {
      if (call.method === 'PATCH') return noContent();
      if (isReadBack(call)) return new Response('boom', { status: 500 });
      return Response.json({ key: 'AAAA1111', version: 4 });
    });
    const message = await rejection(run('zotero_trash_item', { keys: ['AAAA1111'] }));
    expect(message).toContain('read-back failed');
  });
});

describe('collections', () => {
  it('creates a collection and reads it back', async () => {
    stubFetch((call) => {
      if (call.method === 'POST') return Response.json({ success: { '0': 'COLL1111' }, failed: {} });
      return list({
        key: 'COLL1111',
        version: 1,
        data: { key: 'COLL1111', name: 'Thesis', parentCollection: 'PARENT01' },
      });
    });
    const text = await run('zotero_create_collection', { name: 'Thesis', parentCollection: 'PARENT01' });
    expect(text).toContain('created COLL1111');
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual([{ name: 'Thesis', parentCollection: 'PARENT01' }]);
    const read = calls.find((c) => isReadBack(c, 'collections'));
    expect(read?.url.searchParams.get('collectionKey')).toBe('COLL1111');
  });

  it('fetches the version before updating a collection, then verifies the rename', async () => {
    stubFetch((call) => {
      if (call.method === 'PATCH') return noContent();
      if (isReadBack(call, 'collections')) {
        return list({
          key: 'COLL1111',
          version: 8,
          data: { key: 'COLL1111', name: 'Renamed', parentCollection: false },
        });
      }
      return Response.json({ key: 'COLL1111', version: 7, data: { key: 'COLL1111', version: 7, name: 'Old' } });
    });
    const text = await run('zotero_update_collection', { key: 'COLL1111', name: 'Renamed' });
    expect(text).toContain('updated COLL1111');
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PATCH', 'GET']);
    expect(calls[1]?.headers.get('If-Unmodified-Since-Version')).toBe('7');
    expect(calls[1]?.body).toEqual({ name: 'Renamed' });
  });

  it('rejects an update with nothing to change before any request', async () => {
    stubFetch(() => Response.json({}));
    expect(await rejection(run('zotero_update_collection', { key: 'COLL1111' }))).toContain('at least one');
    expect(calls).toHaveLength(0);
  });
});

describe('argument validation (no request is ever made)', () => {
  const fiftyOne = Array.from({ length: 51 }, (_, i) => `KEY${String(i).padStart(5, '0')}`);

  const cases: [string, string, Record<string, unknown>, string][] = [
    ['create: 51 items', 'zotero_create_item', { items: fiftyOne.map(() => ({ itemType: 'book' })) }, 'at most 50'],
    ['create: empty array', 'zotero_create_item', { items: [] }, 'non-empty array'],
    ['create: item not an object', 'zotero_create_item', { items: ['book'] }, 'must be an object'],
    ['create: missing itemType', 'zotero_create_item', { items: [{ title: 'x' }] }, 'itemType'],
    ['create: tags not an array', 'zotero_create_item', { items: [{ itemType: 'book', tags: 'x' }] }, 'tags'],
    [
      'create: write_token too short',
      'zotero_create_item',
      { items: [{ itemType: 'book' }], write_token: 'a'.repeat(31) },
      '32 hexadecimal',
    ],
    [
      'create: write_token not hex',
      'zotero_create_item',
      { items: [{ itemType: 'book' }], write_token: 'z'.repeat(32) },
      '32 hexadecimal',
    ],
    [
      'create collection: write_token malformed',
      'zotero_create_collection',
      { name: 'x', write_token: 'not-a-token' },
      '32 hexadecimal',
    ],
    [
      'update: 51 items',
      'zotero_update_item',
      { items: fiftyOne.map((key) => ({ key, fields: { title: 'x' } })) },
      'at most 50',
    ],
    ['update: empty array', 'zotero_update_item', { items: [] }, 'non-empty array'],
    ['update: non-string key', 'zotero_update_item', { items: [{ key: 123, fields: { title: 'x' } }] }, 'key'],
    ['update: empty fields', 'zotero_update_item', { items: [{ key: 'AAAA1111', fields: {} }] }, 'fields'],
    [
      'update: bad version',
      'zotero_update_item',
      { items: [{ key: 'AAAA1111', fields: { a: 1 }, version: 'x' }] },
      'version',
    ],
    ['trash: 51 keys', 'zotero_trash_item', { keys: fiftyOne }, 'at most 50'],
    ['trash: empty array', 'zotero_trash_item', { keys: [] }, 'non-empty array'],
    ['trash: non-string key', 'zotero_trash_item', { keys: [42] }, 'non-empty strings'],
    ['trash: empty-string key', 'zotero_trash_item', { keys: [''] }, 'non-empty strings'],
    ['trash: keys not an array', 'zotero_trash_item', { keys: 'AAAA1111' }, 'non-empty array'],
    ['trash: duplicate keys', 'zotero_trash_item', { keys: ['AAAA1111', 'AAAA1111'] }, 'duplicate'],
    ['restore: non-string key', 'zotero_restore_item', { keys: [null] }, 'non-empty strings'],
    ['delete: 51 keys', 'zotero_delete_item', { keys: fiftyOne, confirm: fiftyOne.join(',') }, 'at most 50'],
    ['delete: non-string key', 'zotero_delete_item', { keys: [7], confirm: '7' }, 'non-empty strings'],
    ['create collection: no name', 'zotero_create_collection', {}, 'name'],
    ['create collection: name not a string', 'zotero_create_collection', { name: 5 }, 'name'],
    [
      'create collection: parent not a string',
      'zotero_create_collection',
      { name: 'x', parentCollection: 5 },
      'parentCollection',
    ],
    ['update collection: no key', 'zotero_update_collection', { name: 'x' }, 'key'],
    ['delete collection: non-string key', 'zotero_delete_collection', { key: 9, confirm: '9' }, 'key'],
  ];

  for (const [label, name, args, expected] of cases) {
    it(`${label}`, async () => {
      stubFetch(() => Response.json({}));
      expect(await rejection(run(name, args))).toContain(expected);
      expect(calls).toHaveLength(0);
    });
  }
});

// ---------------------------------------------------------------------------
// Library routing. The deployment default in the test env is group 6767052; the
// stubbed account is user 111 with two groups.
// ---------------------------------------------------------------------------

const ACCOUNT_ID = '111';
const DEFAULT_GROUP = '6767052'; // wrangler.jsonc: ZOTERO_LIBRARY_TYPE=group
const OTHER_GROUP = '222';

/** Answers the account/group discovery calls; `rest` answers everything else. */
function stubAccount(rest: (call: Call) => Response, opts: { write?: boolean } = {}): void {
  stubFetch((call) => {
    if (call.url.pathname === '/keys/current') {
      return Response.json({
        userID: Number(ACCOUNT_ID),
        username: 'alice',
        access: {
          user: { library: true, files: true, notes: true, write: true },
          groups: { [OTHER_GROUP]: { library: true, write: opts.write ?? true }, all: { library: true, write: false } },
        },
      });
    }
    if (call.url.pathname === `/users/${ACCOUNT_ID}/groups`) {
      return Response.json([
        { id: Number(DEFAULT_GROUP), data: { name: 'Lab Shared' } },
        { id: Number(OTHER_GROUP), data: { name: 'Reading Club' } },
      ]);
    }
    return rest(call);
  });
}

const discovery = () => calls.filter((c) => c.url.pathname === '/keys/current' || c.url.pathname.endsWith('/groups'));
const dataCalls = () => calls.filter((c) => !discovery().includes(c));

describe('library routing', () => {
  it('omitted library uses the deployment default, with no discovery request', async () => {
    stubFetch(() => list());
    await run('zotero_search', { q: 'x' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.pathname).toBe(`/groups/${DEFAULT_GROUP}/items/top`);
  });

  it("library 'user' reads under /users/<accountId>/", async () => {
    stubAccount(() => list());
    await run('zotero_search', { q: 'x', library: 'user' });
    expect(dataCalls().map((c) => c.url.pathname)).toEqual([`/users/${ACCOUNT_ID}/items/top`]);
  });

  it('a numeric group id reads under /groups/<id>/', async () => {
    stubAccount(() => list());
    await run('zotero_collections', { library: OTHER_GROUP });
    expect(dataCalls().map((c) => c.url.pathname)).toEqual([`/groups/${OTHER_GROUP}/collections`]);
  });

  it('a group name resolves to that group', async () => {
    stubAccount(() => list());
    await run('zotero_tags', { library: 'reading club' });
    expect(dataCalls().map((c) => c.url.pathname)).toEqual([`/groups/${OTHER_GROUP}/tags`]);
  });

  it('a group write goes to /groups/<id>/, never the users prefix, including its read-back', async () => {
    stubAccount((call) => {
      if (call.method === 'PATCH') return noContent();
      if (isReadBack(call)) return list(item('AAAA1111', { deleted: 1 }));
      return Response.json({ key: 'AAAA1111', version: 4 });
    });
    const text = await run('zotero_trash_item', { keys: ['AAAA1111'], library: OTHER_GROUP });
    expect(text).toContain('trashed AAAA1111');
    const touched = dataCalls();
    expect(touched.some((c) => c.method === 'PATCH')).toBe(true);
    for (const c of touched) expect(c.url.pathname.startsWith(`/groups/${OTHER_GROUP}/`), c.url.pathname).toBe(true);
    expect(calls.some((c) => c.url.pathname.startsWith('/users/') && c.method !== 'GET')).toBe(false);
  });

  it("library 'user' write goes to /users/<accountId>/", async () => {
    stubAccount((call) => {
      if (call.method === 'POST') return Response.json({ success: { '0': 'COLL1111' }, failed: {} });
      return list({ key: 'COLL1111', version: 1, data: { key: 'COLL1111', name: 'C' } });
    });
    await run('zotero_create_collection', { name: 'C', library: 'me' });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url.pathname).toBe(`/users/${ACCOUNT_ID}/collections`);
    for (const c of dataCalls()) expect(c.url.pathname.startsWith(`/users/${ACCOUNT_ID}/`), c.url.pathname).toBe(true);
  });

  it('every write tool honours the library argument on every request it makes', async () => {
    const answer = (call: Call): Response => {
      if (call.method === 'POST') return Response.json({ success: { '0': 'NEWKEY01' }, failed: {} });
      if (call.method === 'PATCH' || call.method === 'DELETE') return noContent();
      if (isReadBack(call)) return list(item('AAAA1111', { deleted: 1, title: 'T', itemType: 'book', name: 'N' }));
      return Response.json({ key: 'AAAA1111', version: 4, data: { version: 4 } });
    };
    for (const name of WRITE_TOOLS) {
      stubAccount(answer);
      await run(name, { ...VALID_ARGS[name], library: OTHER_GROUP }).catch(() => undefined); // read-back may disagree; routing is the point
      const touched = dataCalls();
      expect(touched.length, name).toBeGreaterThan(0);
      for (const c of touched)
        expect(c.url.pathname.startsWith(`/groups/${OTHER_GROUP}/`), `${name} ${c.url.pathname}`).toBe(true);
    }
  });

  it('an unknown library name returns the available libraries and makes no write request', async () => {
    stubAccount(() => Response.json({}));
    const message = await rejection(run('zotero_trash_item', { keys: ['AAAA1111'], library: 'nonexistent' }));
    expect(message).toContain('No library matches "nonexistent"');
    expect(message).toContain(`user ${ACCOUNT_ID} "alice"`);
    expect(message).toContain(`group ${OTHER_GROUP} "Reading Club"`);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    expect(dataCalls()).toHaveLength(0);
  });

  it('a non-string library is rejected before any request', async () => {
    stubFetch(() => Response.json({}));
    expect(await rejection(run('zotero_search', { library: 5 }))).toContain('"library" must be a string');
    expect(calls).toHaveLength(0);
  });

  it('a disabled deployment refuses before resolving any library (zero fetch calls)', async () => {
    stubAccount(() => Response.json({}));
    const off = { ...env, ZOTERO_WRITE_ENABLED: 'false' } as unknown as McpCoreEnv;
    for (const name of WRITE_TOOLS) {
      const message = await rejection(run(name, { ...VALID_ARGS[name], library: 'Reading Club' }, off));
      expect(message, name).toContain('ZOTERO_WRITE_ENABLED=false');
    }
    expect(calls).toHaveLength(0);
  });

  it('a delete with a wrong confirm refuses before resolving any library (zero fetch calls)', async () => {
    stubAccount(() => Response.json({}));
    await rejection(run('zotero_delete_item', { keys: ['AAAA1111'], confirm: 'nope', library: 'Reading Club' }));
    await rejection(run('zotero_delete_collection', { key: 'COLL1111', confirm: 'nope', library: OTHER_GROUP }));
    expect(calls).toHaveLength(0);
  });
});

describe('zotero_libraries', () => {
  it('lists the account library first, then groups, with permissions and the default marked', async () => {
    stubAccount(() => Response.json({}));
    const text = await run('zotero_libraries', {});
    const lines = text.split('\n').filter((l) => l.includes(' | '));
    expect(lines).toEqual([
      'user | 111 | "alice" | read/write',
      `group | ${DEFAULT_GROUP} | "Lab Shared" | read-only | [default]`,
      `group | ${OTHER_GROUP} | "Reading Club" | read/write`,
    ]);
    expect(text.split('\n')[0]).toBe('3 libraries.');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tenant write grants. A tenant credential carries what `/keys/current`
// reported; there is no deployment default behind it and no gate between the
// tool and the key, so the tool path itself decides whether this key may write
// this library. Every refusal below must happen before a non-GET leaves.
// ---------------------------------------------------------------------------

const TENANT_OWN = '111';
const TENANT_GROUP = '222';
const TENANT_KEY = 'tenant-a-key';

/** A tenant key reaching its own library and group 222, with the grants a case needs. */
function tenantAccess(
  options: { userWrite?: boolean; groupWrite?: boolean; writesOptIn?: boolean | 'absent' } = {},
): ZoteroAccess {
  // Opted in by default: the grant and confirm cases are not about opt-in, and
  // an access without the field now fails closed. Pass `false` to pin a
  // refusal and `'absent'` to pin the omission the gate-bypass caller produces.
  const { userWrite = true, groupWrite = true, writesOptIn = true } = options;
  const access: ZoteroAccess = {
    mode: 'tenant',
    apiKey: TENANT_KEY,
    tenantId: 'tenant-a',
    keyVersion: 1,
    writeConcurrency: 2,
    reach: {
      userID: TENANT_OWN,
      access: {
        user: { library: true, write: userWrite },
        groups: { [TENANT_GROUP]: { library: true, write: groupWrite } },
      },
      groups: [{ id: TENANT_GROUP, name: 'Shared Lab' }],
    },
  };
  if (writesOptIn !== 'absent') access.writesOptIn = writesOptIn;
  return access;
}

const runAs = async (name: string, args: Record<string, unknown>, access: ZoteroAccess) =>
  asText(await tool(name).run(env as unknown as McpCoreEnv, args, undefined, access));

const writeCalls = () => calls.filter((c) => c.method === 'POST' || c.method === 'PATCH' || c.method === 'DELETE');

/** Version read, PATCH and a read-back that agrees the item is trashed. */
function stubWriteFlow(prefix: string): void {
  stubFetch((call) => {
    if (call.method === 'PATCH') return noContent();
    if (isReadBack(call)) return list(item('AAAA1111', { deleted: 1 }));
    if (call.url.pathname === `${prefix}/items/AAAA1111`) return Response.json({ key: 'AAAA1111', version: 4 });
    throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
  });
}

describe('a read-only key refuses every write tool', () => {
  for (const name of WRITE_TOOLS) {
    it(`${name} refuses, names the key's missing grant, and sends nothing`, async () => {
      stubFetch(() => {
        throw new Error(`a refused write must not reach Zotero (${name})`);
      });

      const message = await rejection(runAs(name, VALID_ARGS[name] ?? {}, tenantAccess({ userWrite: false })));

      expect(message).toContain('no write access');
      // The refusal is about the key's grant, not the key itself.
      expect(message).not.toContain(TENANT_KEY);
      expect(writeCalls()).toHaveLength(0);
      expect(calls).toHaveLength(0);
    });
  }
});

describe('the write grant is per target library', () => {
  it('refuses a write to a group the key cannot write, naming neither the key nor another library', async () => {
    stubFetch(() => {
      throw new Error('a refused write must not reach Zotero');
    });

    const message = await rejection(
      runAs('zotero_trash_item', { keys: ['AAAA1111'], library: TENANT_GROUP }, tenantAccess({ groupWrite: false })),
    );

    expect(message).toContain('no write access');
    expect(message).toContain(`group ${TENANT_GROUP}`);
    expect(message).not.toContain(TENANT_KEY);
    expect(writeCalls()).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("still writes the caller's own library while the group is refused", async () => {
    stubWriteFlow(`/users/${TENANT_OWN}`);

    const text = await runAs(
      'zotero_trash_item',
      { keys: ['AAAA1111'], library: 'me' },
      tenantAccess({ groupWrite: false }),
    );

    expect(text).toContain('trashed AAAA1111');
    expect(calls.some((c) => c.method === 'PATCH' && c.url.pathname === `/users/${TENANT_OWN}/items/AAAA1111`)).toBe(
      true,
    );
    // A single global "user.write" check would have refused this write too.
    for (const call of calls)
      expect(call.url.pathname.startsWith(`/users/${TENANT_OWN}/`), call.url.pathname).toBe(true);
  });

  it('checks the target grant, not one global flag: a group write succeeds when only the group grants write', async () => {
    stubWriteFlow(`/groups/${TENANT_GROUP}`);

    const text = await runAs(
      'zotero_trash_item',
      { keys: ['AAAA1111'], library: TENANT_GROUP },
      tenantAccess({ userWrite: false }),
    );

    expect(text).toContain('trashed AAAA1111');
    expect(calls.some((c) => c.method === 'PATCH' && c.url.pathname === `/groups/${TENANT_GROUP}/items/AAAA1111`)).toBe(
      true,
    );
  });
});

describe('the tenant write opt-in is pinned at the tool layer', () => {
  for (const name of WRITE_TOOLS) {
    it(`${name} refuses when the access says the tenant did not opt in`, async () => {
      stubFetch(() => {
        throw new Error(`a refused write must not reach Zotero (${name})`);
      });

      const message = await rejection(runAs(name, VALID_ARGS[name] ?? {}, tenantAccess({ writesOptIn: false })));

      expect(message).toContain('not enabled for this account');
      expect(calls).toHaveLength(0);
    });
  }

  it('allows the write when the access carries the opt-in, so the pin does not refuse every tenant', async () => {
    stubWriteFlow(`/users/${TENANT_OWN}`);
    const text = await runAs('zotero_trash_item', { keys: ['AAAA1111'] }, tenantAccess({ writesOptIn: true }));
    expect(text).toContain('trashed AAAA1111');
  });
});

describe('a tenant access with no write opt-in fails closed at the tool layer', () => {
  // The gate always sets the field, so this is the shape a caller that bypasses
  // `authorizeTenantRequest` builds by hand. The key grants write on both
  // libraries here: absence alone must refuse, with the gate's own wording.
  for (const name of WRITE_TOOLS) {
    it(`${name} refuses when the access omits writesOptIn, and sends nothing`, async () => {
      stubFetch(() => {
        throw new Error(`a refused write must not reach Zotero (${name})`);
      });

      const message = await rejection(runAs(name, VALID_ARGS[name] ?? {}, tenantAccess({ writesOptIn: 'absent' })));

      expect(message).toBe('Write refused: writes are not enabled for this account.');
      expect(writeCalls()).toHaveLength(0);
      expect(calls).toHaveLength(0);
    });
  }
});

describe('permanent delete keeps its exact confirm in tenant mode', () => {
  it('refuses a wrong item confirm with zero DELETE and zero requests', async () => {
    stubFetch(() => {
      throw new Error('a refused delete must not reach Zotero');
    });

    const message = await rejection(
      runAs('zotero_delete_item', { keys: ['AAAA1111', 'BBBB2222'], confirm: 'AAAA1111' }, tenantAccess()),
    );

    expect(message).toContain('Refused');
    expect(message).toContain('"AAAA1111,BBBB2222"');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it('refuses a wrong collection confirm with zero DELETE and zero requests', async () => {
    stubFetch(() => {
      throw new Error('a refused delete must not reach Zotero');
    });

    const message = await rejection(
      runAs('zotero_delete_collection', { key: 'COLL1111', confirm: 'coll1111' }, tenantAccess()),
    );

    expect(message).toContain('Refused');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});
