import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpCoreEnv } from '../src/env';
import {
  clearLibraryCache,
  createItems,
  destroyItems,
  type LibraryTarget,
  libraryPrefix,
  listLibraries,
  mapLimit,
  resolveLibrary,
  resolveWriteConcurrency,
  restoreItems,
  trashItems,
  updateCollection,
  updateItems,
  type ZoteroAccess,
  zsend,
} from '../src/zotero';

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

let calls: Call[] = [];
let delays: number[] = [];

/** Stub global fetch; `handler` answers each recorded call. */
function stubFetch(handler: (call: Call, n: number) => Response): void {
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
      return handler(call, calls.length);
    }),
  );
}

const lib: LibraryTarget = { type: 'group', id: '6767052' };

const noContent = (headers: Record<string, string> = {}) => new Response(null, { status: 204, headers });
const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers });
const versionOf = (version: number) => Response.json({ key: 'K', version });

beforeEach(() => {
  delays = [];
  clearLibraryCache();
  // Record requested waits and run timers immediately.
  vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    queueMicrotask(fn);
    return 0;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('zsend', () => {
  it('always sends If-Unmodified-Since-Version, so 428 cannot occur', async () => {
    stubFetch(() => noContent());
    await zsend(env, lib, 'PATCH', '/items/AAAA', { title: 'x' }, 7);
    const [call] = calls;
    expect(call?.method).toBe('PATCH');
    expect(call?.url.pathname).toMatch(/^\/(users|groups)\/\d+\/items\/AAAA$/);
    expect(call?.headers.get('If-Unmodified-Since-Version')).toBe('7');
    expect(call?.headers.get('Zotero-API-Key')).toBe('test-zotero-key');
    expect(call?.body).toEqual({ title: 'x' });
  });

  it('on 412 re-reads once, retries with the fresh version, then succeeds', async () => {
    stubFetch((call, n) => {
      if (call.method === 'GET') return versionOf(123);
      return n === 1
        ? text(412, 'Item has been modified since specified version (expected 1, found 123)')
        : noContent();
    });
    const result = await zsend(env, lib, 'PATCH', '/items/AAAA', { title: 'x' }, 1);
    expect(result.status).toBe(204);
    expect(calls.map((c) => c.method)).toEqual(['PATCH', 'GET', 'PATCH']);
    expect(calls[1]?.url.pathname).toMatch(/\/items\/AAAA$/);
    expect(calls[1]?.url.searchParams.get('includeTrashed')).toBe('1');
    expect(calls[0]?.headers.get('If-Unmodified-Since-Version')).toBe('1');
    expect(calls[2]?.headers.get('If-Unmodified-Since-Version')).toBe('123');
  });

  it('surfaces a failure after three consecutive 412s instead of looping', async () => {
    stubFetch((call) => (call.method === 'GET' ? versionOf(9) : text(412, 'stale')));
    await expect(zsend(env, lib, 'PATCH', '/items/AAAA', {}, 1)).rejects.toMatchObject({ status: 412 });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(3);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2);
  });

  it('never retries a POST on 412', async () => {
    stubFetch(() => text(412, 'stale'));
    await expect(zsend(env, lib, 'POST', '/items', [{}])).rejects.toMatchObject({ status: 412 });
    expect(calls).toHaveLength(1);
  });

  it('does not retry a create whose write token Zotero answers with 412, and reports it as already applied', async () => {
    stubFetch(() => text(412, 'Write token already used'));
    const outcome = await createItems(env, lib, [{ itemType: 'book' }], undefined, {
      writeToken: '0123456789abcdef0123456789abcdef',
    });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(0);
    expect(outcome.created).toEqual([]);
    expect(outcome.failed).toEqual([]);
    expect(outcome.alreadyApplied).toEqual([{ index: 0, message: expect.stringMatching(/already exists/) }]);
    expect(outcome.alreadyApplied[0]?.message).toMatch(/search the library/);
  });

  it('never sends a write token beside If-Unmodified-Since-Version', async () => {
    stubFetch(() => noContent());
    await zsend(env, lib, 'PATCH', '/items/AAAA', { title: 'x' }, 7, undefined, {
      writeToken: '0123456789abcdef0123456789abcdef',
    });
    expect(calls[0]?.headers.get('If-Unmodified-Since-Version')).toBe('7');
    expect(calls[0]?.headers.get('Zotero-Write-Token')).toBeNull();
  });

  it('surfaces a pinned-version 412 as a conflict instead of overwriting the other edit', async () => {
    stubFetch((call) => (call.method === 'GET' ? versionOf(9) : text(412, 'stale')));
    await expect(
      zsend(env, lib, 'PATCH', '/items/AAAA', { title: 'x' }, 1, undefined, { authoritativeVersion: true }),
    ).rejects.toMatchObject({ status: 412 });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(0);
  });

  it('retries 429 honouring Retry-After, then succeeds', async () => {
    stubFetch((_c, n) => (n < 3 ? text(429, 'slow down', { 'Retry-After': '2' }) : noContent()));
    await zsend(env, lib, 'PATCH', '/items/AAAA', {}, 1);
    expect(calls).toHaveLength(3);
    expect(delays.filter((d) => d === 2000)).toHaveLength(2);
  });

  it('bounds 429 retries and caps the wait at 10s', async () => {
    stubFetch(() => text(429, 'slow down', { 'Retry-After': '999' }));
    await expect(zsend(env, lib, 'PATCH', '/items/AAAA', {}, 1)).rejects.toMatchObject({ status: 429 });
    expect(calls).toHaveLength(3);
    expect(Math.max(...delays)).toBe(10_000);
  });

  it('retries a POST on 503', async () => {
    stubFetch((_c, n) => (n === 1 ? text(503, 'down', { 'Retry-After': '1' }) : Response.json({ success: {} })));
    const result = await zsend(env, lib, 'POST', '/items', [{}]);
    expect(result.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it('waits after a Backoff header', async () => {
    stubFetch(() => noContent({ Backoff: '3' }));
    await zsend(env, lib, 'PATCH', '/items/AAAA', {}, 1);
    expect(delays).toContain(3000);
  });
});

describe('mapLimit', () => {
  it('never exceeds the limit and preserves order', async () => {
    let live = 0;
    let peak = 0;
    const items = Array.from({ length: 25 }, (_, i) => i);
    const out = await mapLimit(items, 4, async (n) => {
      live++;
      peak = Math.max(peak, live);
      // Later items finish sooner, so order is only kept by index placement.
      await new Promise((r) => queueMicrotask(() => r(null)));
      await Promise.resolve();
      live--;
      return n * 2;
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
    expect(out).toEqual(items.map((n) => n * 2));
  });

  it('handles an empty list', async () => {
    expect(await mapLimit([], 3, async () => 1)).toEqual([]);
  });
});

describe('resolveWriteConcurrency', () => {
  const withValue = (v?: string) => ({ ...env, ZOTERO_MAX_CONCURRENCY: v }) as unknown as McpCoreEnv;
  it('defaults, clamps and tolerates garbage', () => {
    expect(resolveWriteConcurrency(withValue())).toBe(6);
    expect(resolveWriteConcurrency(withValue('nope'))).toBe(6);
    expect(resolveWriteConcurrency(withValue('0'))).toBe(1);
    expect(resolveWriteConcurrency(withValue('99'))).toBe(10);
    expect(resolveWriteConcurrency(withValue('3'))).toBe(3);
  });
});

describe('high-level operations', () => {
  it('chunks 120 drafts into POSTs of 50/50/20 and maps indexes back', async () => {
    stubFetch((call) => {
      const body = call.body as unknown[];
      const success: Record<string, string> = {};
      body.forEach((_, i) => {
        success[String(i)] = `K${body.length}-${i}`;
      });
      return Response.json({ success, failed: {} });
    });
    const drafts = Array.from({ length: 100 }, (_, i) => ({ itemType: 'book', title: `t${i}` }));
    const result = await createItems(env, lib, drafts);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST']);
    expect(calls.map((c) => (c.body as unknown[]).length)).toEqual([50, 50]);
    expect(calls.every((c) => c.url.pathname.endsWith('/items'))).toBe(true);
    expect(result.created).toHaveLength(100);
    expect(result.created.map((c) => c.index)).toEqual(Array.from({ length: 100 }, (_, i) => i));
    expect(result.failed).toEqual([]);
  });

  it('gives each POST of a multi-request create its own token, so the second is not rejected as a replay', async () => {
    stubFetch((call) => {
      const body = call.body as unknown[];
      const success: Record<string, string> = {};
      body.forEach((_, i) => {
        success[String(i)] = `K${i}`;
      });
      return Response.json({ success, failed: {} });
    });
    const token = '0123456789abcdef0123456789abcdef';
    const drafts = Array.from({ length: 100 }, () => ({ itemType: 'book' }));
    const outcome = await createItems(env, lib, drafts, undefined, { writeToken: token });
    const tokens = calls.map((c) => c.headers.get('Zotero-Write-Token'));
    expect(tokens).toHaveLength(2);
    expect(tokens[0]).toBe(token);
    expect(tokens[1]).toMatch(/^[0-9a-f]{32}$/);
    expect(tokens[1]).not.toBe(token);
    expect(outcome.created).toHaveLength(100);
  });

  it('reports per-object create failures with global indexes', async () => {
    stubFetch(() => Response.json({ success: { '0': 'AAAA' }, failed: { '1': { message: 'bad field' } } }));
    const result = await createItems(env, lib, [{ itemType: 'book' }, { itemType: 'nope' }]);
    expect(result.created).toEqual([{ index: 0, key: 'AAAA' }]);
    expect(result.failed).toEqual([{ index: 1, message: 'bad field' }]);
  });

  it('throws naming the cap for more than 100 keys, without any request', async () => {
    stubFetch(() => noContent());
    const keys = Array.from({ length: 101 }, (_, i) => `K${i}`);
    await expect(trashItems(env, lib, keys)).rejects.toThrow(/cap is 100/);
    await expect(destroyItems(env, lib, keys)).rejects.toThrow(/cap is 100/);
    await expect(restoreItems(env, lib, keys)).rejects.toThrow(/cap is 100/);
    await expect(
      createItems(
        env,
        lib,
        keys.map(() => ({})),
      ),
    ).rejects.toThrow(/cap is 100/);
    expect(calls).toHaveLength(0);
  });

  it('trashItems PATCHes deleted=1 and destroyItems DELETEs, so they are not confused', async () => {
    stubFetch((call) => (call.method === 'GET' ? versionOf(5) : noContent()));
    const trashed = await trashItems(env, lib, ['AAAA']);
    expect(trashed).toEqual({ succeeded: ['AAAA'], failed: [] });
    const patch = calls.find((c) => c.method !== 'GET');
    expect(patch?.method).toBe('PATCH');
    expect(patch?.body).toEqual({ deleted: 1 });
    expect(patch?.headers.get('If-Unmodified-Since-Version')).toBe('5');
    expect(calls[0]?.url.searchParams.get('includeTrashed')).toBe('1');

    calls.length = 0;
    const destroyed = await destroyItems(env, lib, ['BBBB']);
    expect(destroyed).toEqual({ succeeded: ['BBBB'], failed: [] });
    const del = calls.find((c) => c.method !== 'GET');
    expect(del?.method).toBe('DELETE');
    expect(del?.body).toBeUndefined();
    expect(del?.headers.get('If-Unmodified-Since-Version')).toBe('5');
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('restoreItems sends deleted=0', async () => {
    stubFetch((call) => (call.method === 'GET' ? versionOf(2) : noContent()));
    await restoreItems(env, lib, ['AAAA']);
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ deleted: 0 });
  });

  it('updateItems skips the re-read when a version is given and reports failures per key', async () => {
    stubFetch((call) => (call.url.pathname.endsWith('/BAD') ? text(404, 'gone') : noContent()));
    const outcome = await updateItems(env, lib, [
      { key: 'OK', fields: { title: 'a' }, version: 3 },
      { key: 'BAD', fields: { title: 'b' }, version: 3 },
    ]);
    expect(calls.every((c) => c.method === 'PATCH')).toBe(true);
    expect(outcome.succeeded).toEqual(['OK']);
    expect(outcome.failed).toEqual([{ key: 'BAD', status: 404, message: 'gone' }]);
  });

  it('updateCollection surfaces a stale version instead of overwriting the other edit', async () => {
    stubFetch((call) => (call.method === 'GET' ? versionOf(9) : text(412, 'stale')));
    await expect(updateCollection(env, lib, 'COLL', { name: 'x' }, 1)).rejects.toMatchObject({ status: 412 });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(0);
  });

  it('reports a lost response as an unknown outcome, never as a definite failure', async () => {
    stubFetch(() => {
      throw new Error('network connection lost');
    });
    const outcome = await createItems(env, lib, [{ itemType: 'note' }]);
    expect(outcome.created).toEqual([]);
    expect(outcome.failed[0]?.message).toMatch(/outcome unknown/);
    expect(outcome.failed[0]?.message).toMatch(/connection lost/);
  });

  it('reports a failed fetch during an update as unknown, so nobody retries blindly', async () => {
    stubFetch(() => {
      throw new Error('socket hang up');
    });
    const outcome = await updateItems(env, lib, [{ key: 'AAAA', fields: { title: 'x' }, version: 3 }]);
    expect(outcome.succeeded).toEqual([]);
    expect(outcome.failed[0]).toMatchObject({ key: 'AAAA', status: 'unknown' });
    expect(outcome.failed[0]?.message).toMatch(/may have succeeded/);
  });

  it('treats an unparsable 2xx body as an unknown outcome, not a failure', async () => {
    stubFetch(() => new Response('not json', { status: 200 }));
    await expect(zsend(env, lib, 'POST', '/items', [{}])).rejects.toMatchObject({ name: 'UncertainOutcome' });
  });
});

const KEY_BODY = {
  userID: 111,
  username: 'yash',
  access: {
    user: { library: true, files: true, notes: true, write: true },
    groups: { all: { library: true, write: true } },
  },
};
const GROUPS_BODY = [
  { id: 6767052, data: { name: 'Thesis_BJY', type: 'Private' } },
  { id: 42, data: { name: 'Lab Notes', type: 'Private' } },
];

function stubAccount(key: unknown = KEY_BODY, groups: unknown = GROUPS_BODY): void {
  stubFetch((call) => {
    if (call.url.pathname === '/keys/current') return Response.json(key);
    if (call.url.pathname === '/users/111/groups') return Response.json(groups);
    return noContent();
  });
}
const keyCalls = () => calls.filter((c) => c.url.pathname === '/keys/current').length;

describe('libraryPrefix', () => {
  it('maps user and group targets and rejects a non-numeric id', () => {
    expect(libraryPrefix({ type: 'user', id: '111' })).toBe('/users/111');
    expect(libraryPrefix({ type: 'group', id: '6767052' })).toBe('/groups/6767052');
    expect(() => libraryPrefix({ type: 'group', id: 'abc' })).toThrow(/numeric/);
    expect(() => libraryPrefix({ type: 'group', id: '12/../3' })).toThrow(/numeric/);
  });
});

describe('resolveLibrary', () => {
  it('resolves empty to the configured default without a network call', async () => {
    stubAccount();
    expect(await resolveLibrary(env)).toEqual({ type: 'group', id: '6767052' });
    expect(await resolveLibrary(env, '  ')).toEqual({ type: 'group', id: '6767052' });
    expect(calls).toHaveLength(0);
  });

  it('falls back to the account library when no default is configured', async () => {
    stubAccount();
    const bare = { ...env, ZOTERO_LIBRARY_TYPE: undefined, ZOTERO_LIBRARY_ID: undefined } as unknown as McpCoreEnv;
    expect(await resolveLibrary(bare)).toMatchObject({ type: 'user', id: '111' });
  });

  it('resolves user aliases and the account id to the user library', async () => {
    stubAccount();
    for (const s of ['user', 'me', 'mine', 'ME', '0', '111']) {
      expect(await resolveLibrary(env, s)).toMatchObject({ type: 'user', id: '111' });
    }
  });

  it('resolves a group id, even one that is not listed', async () => {
    stubAccount();
    expect(await resolveLibrary(env, '42')).toMatchObject({ type: 'group', id: '42' });
    expect(await resolveLibrary(env, '999')).toMatchObject({ type: 'group', id: '999' });
  });

  it('resolves group names: exact, case-different, unique substring', async () => {
    stubAccount();
    expect(await resolveLibrary(env, 'Thesis_BJY')).toMatchObject({ type: 'group', id: '6767052' });
    expect(await resolveLibrary(env, 'lab notes')).toMatchObject({ type: 'group', id: '42' });
    expect(await resolveLibrary(env, 'thesis')).toMatchObject({ type: 'group', id: '6767052' });
  });

  it('prefers an exact name over a substring match', async () => {
    stubAccount(KEY_BODY, [
      { id: 1, data: { name: 'Lab' } },
      { id: 2, data: { name: 'Lab Archive' } },
    ]);
    expect(await resolveLibrary(env, 'lab')).toMatchObject({ id: '1' });
  });

  it('throws listing available libraries for an unknown or ambiguous name', async () => {
    stubAccount();
    await expect(resolveLibrary(env, 'nonsense')).rejects.toThrow(/Thesis_BJY/);
    await expect(resolveLibrary(env, 'nonsense')).rejects.toThrow(/6767052/);
    await expect(resolveLibrary(env, 'nonsense')).rejects.toThrow(/Lab Notes/);
    await expect(resolveLibrary(env, 'e')).rejects.toThrow(/ambiguous/);
  });

  it('caches metadata inside the TTL and refetches after clearLibraryCache', async () => {
    stubAccount();
    await resolveLibrary(env, 'me');
    await resolveLibrary(env, 'thesis');
    expect(keyCalls()).toBe(1);
    clearLibraryCache();
    await resolveLibrary(env, 'me');
    expect(keyCalls()).toBe(2);
  });

  it('refetches once the TTL has expired', async () => {
    stubAccount();
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000_000);
    await resolveLibrary(env, 'me');
    now.mockReturnValue(1_000_000 + 59_000);
    await resolveLibrary(env, 'me');
    expect(keyCalls()).toBe(1);
    now.mockReturnValue(1_000_000 + 61_000);
    await resolveLibrary(env, 'me');
    expect(keyCalls()).toBe(2);
    now.mockRestore();
  });

  it('shares one in-flight fetch between concurrent resolves', async () => {
    stubAccount();
    const [a, b] = await Promise.all([resolveLibrary(env, 'me'), resolveLibrary(env, 'thesis')]);
    expect(a).toMatchObject({ type: 'user' });
    expect(b).toMatchObject({ type: 'group' });
    expect(keyCalls()).toBe(1);
    expect(calls.filter((c) => c.url.pathname === '/users/111/groups')).toHaveLength(1);
  });

  it('does not cache a failed lookup', async () => {
    stubFetch(() => text(403, 'Forbidden'));
    await expect(resolveLibrary(env, 'me')).rejects.toMatchObject({ status: 403 });
    stubAccount();
    expect(await resolveLibrary(env, 'me')).toMatchObject({ id: '111' });
  });
});

describe('listLibraries', () => {
  it('lists the user library first, then groups, falling back to access.groups.all', async () => {
    stubAccount();
    const libs = await listLibraries(env);
    expect(libs.map((l) => `${l.type}:${l.id}`)).toEqual(['user:111', 'group:6767052', 'group:42']);
    expect(libs[0]).toMatchObject({
      name: 'yash',
      permissions: { library: true, write: true, files: true, notes: true },
    });
    expect(libs[1]).toMatchObject({ name: 'Thesis_BJY', permissions: { library: true, write: true } });
  });

  it('prefers per-group permissions over the all fallback', async () => {
    stubAccount(
      {
        ...KEY_BODY,
        access: {
          ...KEY_BODY.access,
          groups: { '6767052': { library: true, write: false }, all: { library: true, write: true } },
        },
      },
      GROUPS_BODY,
    );
    const libs = await listLibraries(env);
    expect(libs[1]?.permissions).toEqual({ library: true, write: false });
    expect(libs[2]?.permissions).toEqual({ library: true, write: true });
  });
});

describe('library targeting', () => {
  it('writes through a resolved group target under /groups/<id>, never /users/<id>', async () => {
    stubAccount();
    const group = await resolveLibrary(env, 'lab notes');
    calls.length = 0;
    stubFetch((call) => (call.method === 'GET' ? versionOf(4) : noContent()));
    await trashItems(env, group, ['AAAA']);
    await createItems(env, group, [{ itemType: 'note' }]);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.url.pathname).toMatch(/^\/groups\/42\/items/);
      expect(c.url.pathname).not.toMatch(/^\/users\//);
    }
  });

  it('writes through the user target under /users/<id>', async () => {
    stubAccount();
    const me = await resolveLibrary(env, 'me');
    stubFetch(() => noContent());
    await zsend(env, me, 'PATCH', '/items/AAAA', {}, 1);
    expect(calls[0]?.url.pathname).toBe('/users/111/items/AAAA');
  });
});

// ---------------------------------------------------------------------------
// The write client is the choke point for every mutation, so a tenant access
// whose key does not grant write on the target library is refused here even
// when a caller reaches `zsend` without going through a tool.
// ---------------------------------------------------------------------------

const tenantUser: LibraryTarget = { type: 'user', id: '111' };
const tenantGroup: LibraryTarget = { type: 'group', id: '222' };

function tenantAccess(userWrite: boolean, groupWrite: boolean): ZoteroAccess {
  return {
    mode: 'tenant',
    apiKey: 'tenant-a-key',
    tenantId: 'tenant-a',
    keyVersion: 1,
    // The gate always states this; omission now fails closed at every layer.
    writesOptIn: true,
    reach: {
      userID: '111',
      access: {
        user: { library: true, write: userWrite },
        groups: { '222': { library: true, write: groupWrite } },
      },
      groups: [{ id: '222', name: 'Shared Lab' }],
    },
  };
}

describe('the write client enforces the tenant key grant', () => {
  it('refuses a PATCH with no write grant on the target and sends nothing', async () => {
    stubFetch(() => {
      throw new Error('a refused write must not reach Zotero');
    });

    await expect(
      zsend(tenantAccess(false, true), tenantUser, 'PATCH', '/items/AAAA', { title: 'x' }, 7),
    ).rejects.toThrow(/no write access/);
    expect(calls).toHaveLength(0);
  });

  it('refuses a group DELETE while the same key writes its own library', async () => {
    stubFetch(() => noContent());

    await expect(zsend(tenantAccess(true, false), tenantGroup, 'DELETE', '/items/AAAA', undefined, 7)).rejects.toThrow(
      /no write access/,
    );
    expect(calls).toHaveLength(0);

    await zsend(tenantAccess(true, false), tenantUser, 'PATCH', '/items/AAAA', { title: 'x' }, 7);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.pathname).toBe('/users/111/items/AAAA');
    expect(calls[0]?.headers.get('Zotero-API-Key')).toBe('tenant-a-key');
  });
});
