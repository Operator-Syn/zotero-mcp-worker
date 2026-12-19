import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createItems,
  destroyItems,
  mapLimit,
  resolveWriteConcurrency,
  restoreItems,
  trashItems,
  updateCollection,
  updateItems,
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
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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

const noContent = (headers: Record<string, string> = {}) => new Response(null, { status: 204, headers });
const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers });
const versionOf = (version: number) => Response.json({ key: 'K', version });

beforeEach(() => {
  delays = [];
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
    await zsend(env, 'PATCH', '/items/AAAA', { title: 'x' }, 7);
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
    const result = await zsend(env, 'PATCH', '/items/AAAA', { title: 'x' }, 1);
    expect(result.status).toBe(204);
    expect(calls.map((c) => c.method)).toEqual(['PATCH', 'GET', 'PATCH']);
    expect(calls[1]?.url.pathname).toMatch(/\/items\/AAAA$/);
    expect(calls[1]?.url.searchParams.get('includeTrashed')).toBe('1');
    expect(calls[0]?.headers.get('If-Unmodified-Since-Version')).toBe('1');
    expect(calls[2]?.headers.get('If-Unmodified-Since-Version')).toBe('123');
  });

  it('surfaces a failure after three consecutive 412s instead of looping', async () => {
    stubFetch((call) => (call.method === 'GET' ? versionOf(9) : text(412, 'stale')));
    await expect(zsend(env, 'PATCH', '/items/AAAA', {}, 1)).rejects.toMatchObject({ status: 412 });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(3);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2);
  });

  it('never retries a POST on 412', async () => {
    stubFetch(() => text(412, 'stale'));
    await expect(zsend(env, 'POST', '/items', [{}])).rejects.toMatchObject({ status: 412 });
    expect(calls).toHaveLength(1);
  });

  it('surfaces a pinned-version 412 as a conflict instead of overwriting the other edit', async () => {
    stubFetch((call) => (call.method === 'GET' ? versionOf(9) : text(412, 'stale')));
    await expect(
      zsend(env, 'PATCH', '/items/AAAA', { title: 'x' }, 1, undefined, { authoritativeVersion: true }),
    ).rejects.toMatchObject({ status: 412 });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(0);
  });

  it('retries 429 honouring Retry-After, then succeeds', async () => {
    stubFetch((_c, n) => (n < 3 ? text(429, 'slow down', { 'Retry-After': '2' }) : noContent()));
    await zsend(env, 'PATCH', '/items/AAAA', {}, 1);
    expect(calls).toHaveLength(3);
    expect(delays.filter((d) => d === 2000)).toHaveLength(2);
  });

  it('bounds 429 retries and caps the wait at 10s', async () => {
    stubFetch(() => text(429, 'slow down', { 'Retry-After': '999' }));
    await expect(zsend(env, 'PATCH', '/items/AAAA', {}, 1)).rejects.toMatchObject({ status: 429 });
    expect(calls).toHaveLength(3);
    expect(Math.max(...delays)).toBe(10_000);
  });

  it('retries a POST on 503', async () => {
    stubFetch((_c, n) => (n === 1 ? text(503, 'down', { 'Retry-After': '1' }) : Response.json({ success: {} })));
    const result = await zsend(env, 'POST', '/items', [{}]);
    expect(result.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it('waits after a Backoff header', async () => {
    stubFetch(() => noContent({ Backoff: '3' }));
    await zsend(env, 'PATCH', '/items/AAAA', {}, 1);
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
  const withValue = (v?: string) => ({ ...env, ZOTERO_MAX_CONCURRENCY: v }) as unknown as Env;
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
    const result = await createItems(env, drafts);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST']);
    expect(calls.map((c) => (c.body as unknown[]).length)).toEqual([50, 50]);
    expect(calls.every((c) => c.url.pathname.endsWith('/items'))).toBe(true);
    expect(result.created).toHaveLength(100);
    expect(result.created.map((c) => c.index)).toEqual(Array.from({ length: 100 }, (_, i) => i));
    expect(result.failed).toEqual([]);
  });

  it('reports per-object create failures with global indexes', async () => {
    stubFetch(() => Response.json({ success: { '0': 'AAAA' }, failed: { '1': { message: 'bad field' } } }));
    const result = await createItems(env, [{ itemType: 'book' }, { itemType: 'nope' }]);
    expect(result.created).toEqual([{ index: 0, key: 'AAAA' }]);
    expect(result.failed).toEqual([{ index: 1, message: 'bad field' }]);
  });

  it('throws naming the cap for more than 100 keys, without any request', async () => {
    stubFetch(() => noContent());
    const keys = Array.from({ length: 101 }, (_, i) => `K${i}`);
    await expect(trashItems(env, keys)).rejects.toThrow(/cap is 100/);
    await expect(destroyItems(env, keys)).rejects.toThrow(/cap is 100/);
    await expect(restoreItems(env, keys)).rejects.toThrow(/cap is 100/);
    await expect(
      createItems(
        env,
        keys.map(() => ({})),
      ),
    ).rejects.toThrow(/cap is 100/);
    expect(calls).toHaveLength(0);
  });

  it('trashItems PATCHes deleted=1 and destroyItems DELETEs, so they are not confused', async () => {
    stubFetch((call) => (call.method === 'GET' ? versionOf(5) : noContent()));
    const trashed = await trashItems(env, ['AAAA']);
    expect(trashed).toEqual({ succeeded: ['AAAA'], failed: [] });
    const patch = calls.find((c) => c.method !== 'GET');
    expect(patch?.method).toBe('PATCH');
    expect(patch?.body).toEqual({ deleted: 1 });
    expect(patch?.headers.get('If-Unmodified-Since-Version')).toBe('5');
    expect(calls[0]?.url.searchParams.get('includeTrashed')).toBe('1');

    calls.length = 0;
    const destroyed = await destroyItems(env, ['BBBB']);
    expect(destroyed).toEqual({ succeeded: ['BBBB'], failed: [] });
    const del = calls.find((c) => c.method !== 'GET');
    expect(del?.method).toBe('DELETE');
    expect(del?.body).toBeUndefined();
    expect(del?.headers.get('If-Unmodified-Since-Version')).toBe('5');
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('restoreItems sends deleted=0', async () => {
    stubFetch((call) => (call.method === 'GET' ? versionOf(2) : noContent()));
    await restoreItems(env, ['AAAA']);
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ deleted: 0 });
  });

  it('updateItems skips the re-read when a version is given and reports failures per key', async () => {
    stubFetch((call) => (call.url.pathname.endsWith('/BAD') ? text(404, 'gone') : noContent()));
    const outcome = await updateItems(env, [
      { key: 'OK', fields: { title: 'a' }, version: 3 },
      { key: 'BAD', fields: { title: 'b' }, version: 3 },
    ]);
    expect(calls.every((c) => c.method === 'PATCH')).toBe(true);
    expect(outcome.succeeded).toEqual(['OK']);
    expect(outcome.failed).toEqual([{ key: 'BAD', status: 404, message: 'gone' }]);
  });

  it('updateCollection surfaces a stale version instead of overwriting the other edit', async () => {
    stubFetch((call) => (call.method === 'GET' ? versionOf(9) : text(412, 'stale')));
    await expect(updateCollection(env, 'COLL', { name: 'x' }, 1)).rejects.toMatchObject({ status: 412 });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(0);
  });

  it('reports a lost response as an unknown outcome, never as a definite failure', async () => {
    stubFetch(() => {
      throw new Error('network connection lost');
    });
    const outcome = await createItems(env, [{ itemType: 'note' }]);
    expect(outcome.created).toEqual([]);
    expect(outcome.failed[0]?.message).toMatch(/outcome unknown/);
    expect(outcome.failed[0]?.message).toMatch(/connection lost/);
  });

  it('reports a failed fetch during an update as unknown, so nobody retries blindly', async () => {
    stubFetch(() => {
      throw new Error('socket hang up');
    });
    const outcome = await updateItems(env, [{ key: 'AAAA', fields: { title: 'x' }, version: 3 }]);
    expect(outcome.succeeded).toEqual([]);
    expect(outcome.failed[0]).toMatchObject({ key: 'AAAA', status: 'unknown' });
    expect(outcome.failed[0]?.message).toMatch(/may have succeeded/);
  });

  it('treats an unparsable 2xx body as an unknown outcome, not a failure', async () => {
    stubFetch(() => new Response('not json', { status: 200 }));
    await expect(zsend(env, 'POST', '/items', [{}])).rejects.toMatchObject({ name: 'UncertainOutcome' });
  });
});
