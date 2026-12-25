import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearReadPacing,
  type LibraryTarget,
  READ_CONCURRENCY,
  READ_RETRY_TOTAL_MS,
  READ_RETRY_WAIT_CAP_MS,
  type ZoteroAccess,
  ZoteroError,
  zget,
  zgetFile,
} from '../src/zotero';

/**
 * Read retries (issue #363). Zotero's documented contract: a 429 may carry `Retry-After: <seconds>`,
 * a client without one should back off exponentially, any response may carry `Backoff: <seconds>`, and a
 * client should make no more than four concurrent requests. Zotero is stubbed at `fetch` and timers run
 * immediately while the requested waits are recorded, so none of this sleeps for real and none of it
 * touches the real service.
 */

const lib: LibraryTarget = { type: 'group', id: '6767052' };

let calls: URL[] = [];
let delays: number[] = [];

function stubFetch(handler: (n: number, url: URL) => Response | Promise<Response>): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push(url);
      return handler(calls.length, url);
    }),
  );
}

const ok = (headers: Record<string, string> = {}) => Response.json([{ key: 'AAAA1111' }], { headers });
const limited = (headers: Record<string, string> = {}, status = 429) =>
  new Response('slow down', { status, headers });
/** The waits the client asked for, minus the sub-250 ms jitter that follows each one. */
const waits = () => delays.filter((ms) => ms > 250);

const tenant = (id: string): ZoteroAccess => ({
  mode: 'tenant',
  apiKey: 'tenant-key',
  tenantId: id,
  keyVersion: 1,
});

beforeEach(() => {
  delays = [];
  clearReadPacing();
  vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    queueMicrotask(fn);
    return 0;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('zget retries a rate-limited read', () => {
  it('waits the Retry-After seconds and then succeeds', async () => {
    stubFetch((n) => (n < 3 ? limited({ 'Retry-After': '2' }) : ok()));
    const { data } = await zget<unknown[]>(env, lib, '/items/ABCD2345/children');
    expect(data).toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(waits()).toEqual([2000, 2000]);
  });

  it('backs off exponentially when Zotero gives no Retry-After', async () => {
    stubFetch((n) => (n < 3 ? limited() : ok()));
    await zget(env, lib, '/items/top');
    expect(calls).toHaveLength(3);
    expect(waits()).toEqual([1000, 2000]);
  });

  it('retries a 503 the same way', async () => {
    stubFetch((n) => (n === 1 ? limited({ 'Retry-After': '1' }, 503) : ok()));
    await zget(env, lib, '/items/top');
    expect(calls).toHaveLength(2);
  });

  it('never retries a failure that waiting cannot fix', async () => {
    stubFetch(() => new Response('nope', { status: 404 }));
    await expect(zget(env, lib, '/items/ABCD2345')).rejects.toMatchObject({ status: 404 });
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it('is bounded: three attempts in all, then the error says how long Zotero asked for', async () => {
    stubFetch(() => limited({ 'Retry-After': '3' }));
    const failure = await zget(env, lib, '/items/ABCD2345/children').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ZoteroError);
    expect(calls).toHaveLength(3);
    const error = failure as ZoteroError;
    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBe(3);
    expect(error.message).toContain('Zotero API 429 on GET /items/:key/children: the rate limit was exceeded');
    expect(error.message).toContain('asked for a wait of 3 seconds');
    expect(error.message).toContain('retried 2 times');
  });

  it('does not sleep for a huge upstream value: it fails at once and reports the number', async () => {
    stubFetch(() => limited({ 'Retry-After': '86400' }));
    const failure = (await zget(env, lib, '/items/top').catch((error: unknown) => error)) as ZoteroError;
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(failure.retryAfterSeconds).toBe(86_400);
    expect(failure.message).toContain('asked for a wait of 86400 seconds');
    expect(failure.message).toContain('retried 0 times');
  });

  it('reads an HTTP-date Retry-After in seconds and still bounds it', async () => {
    const inTwoHours = new Date(Date.now() + 2 * 3600 * 1000).toUTCString();
    stubFetch(() => limited({ 'Retry-After': inTwoHours }));
    const failure = (await zget(env, lib, '/items/top').catch((error: unknown) => error)) as ZoteroError;
    expect(calls).toHaveLength(1);
    expect(failure.retryAfterSeconds).toBeGreaterThan(7000);
  });

  it('treats a garbage Retry-After as absent and backs off instead', async () => {
    stubFetch((n) => (n === 1 ? limited({ 'Retry-After': 'soon' }) : ok()));
    await zget(env, lib, '/items/top');
    expect(waits()).toEqual([1000]);
  });

  it('stops when the next wait would pass the total budget, even if each wait is allowed', async () => {
    const each = READ_RETRY_WAIT_CAP_MS / 1000;
    expect(each * 2).toBeGreaterThan(READ_RETRY_TOTAL_MS / 1000);
    stubFetch(() => limited({ 'Retry-After': String(each) }));
    const failure = (await zget(env, lib, '/items/top').catch((error: unknown) => error)) as ZoteroError;
    expect(calls).toHaveLength(2);
    expect(waits()).toEqual([READ_RETRY_WAIT_CAP_MS]);
    expect(failure.message).toContain('retried 1 time');
    expect(failure.message).not.toContain('retried 1 times');
    expect(failure.message).toContain(`waited ${each} seconds`);
  });

  it('honours an abort while it waits', async () => {
    const controller = new AbortController();
    stubFetch(() => {
      controller.abort(new Error('client went away'));
      return limited({ 'Retry-After': '1' });
    });
    await expect(zget(env, lib, '/items/top', {}, controller.signal)).rejects.toThrow('client went away');
    expect(calls).toHaveLength(1);
  });
});

describe('Backoff', () => {
  it('delays the next read from the same credential, bounded, and not another credential', async () => {
    stubFetch(() => ok({ Backoff: '3' }));
    await zget(tenant('t1'), lib, '/items/top');
    expect(delays).toEqual([]);

    await zget(tenant('t2'), lib, '/items/top');
    expect(delays).toEqual([]);

    await zget(tenant('t1'), lib, '/items/top');
    const [wait] = waits();
    expect(wait).toBeGreaterThan(2500);
    expect(wait).toBeLessThanOrEqual(3000);
  });

  it('never waits longer than the cap for a huge Backoff', async () => {
    stubFetch(() => ok({ Backoff: '99999' }));
    await zget(tenant('t1'), lib, '/items/top');
    await zget(tenant('t1'), lib, '/items/top');
    expect(Math.max(...waits())).toBeLessThanOrEqual(READ_RETRY_WAIT_CAP_MS);
  });
});

describe('read concurrency', () => {
  function gated() {
    let live = 0;
    let peak = 0;
    const release: Array<() => void> = [];
    stubFetch(async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise<void>((resolve) => release.push(resolve));
      live -= 1;
      return ok();
    });
    return {
      peak: () => peak,
      async drain(total: number) {
        for (let released = 0; released < total; ) {
          await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
          const next = release.shift();
          if (next === undefined) continue;
          next();
          released += 1;
        }
      },
    };
  }

  it('never has more than the limit in flight for one credential', async () => {
    expect(READ_CONCURRENCY).toBe(4);
    const probe = gated();
    const all = Promise.all(Array.from({ length: 12 }, () => zget(tenant('t1'), lib, '/items/top')));
    await probe.drain(12);
    await all;
    expect(probe.peak()).toBe(READ_CONCURRENCY);
    expect(calls).toHaveLength(12);
  });

  it('keeps one credential from queuing another behind it', async () => {
    const probe = gated();
    const a = Promise.all(Array.from({ length: 6 }, () => zget(tenant('t1'), lib, '/items/top')));
    const b = Promise.all(Array.from({ length: 6 }, () => zget(tenant('t2'), lib, '/items/top')));
    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
    expect(calls.length).toBe(2 * READ_CONCURRENCY);
    await probe.drain(12);
    await Promise.all([a, b]);
  });

  it('gives its slot back when the request fails, so a failure cannot wedge the credential', async () => {
    stubFetch(() => new Response('gone', { status: 404 }));
    for (let i = 0; i < READ_CONCURRENCY * 2; i += 1) {
      await expect(zget(tenant('t1'), lib, '/items/NOPE0000')).rejects.toMatchObject({ status: 404 });
    }
    stubFetch(() => ok());
    await expect(zget(tenant('t1'), lib, '/items/top')).resolves.toBeDefined();
  });
});

describe('zgetFile', () => {
  it('retries a rate-limited file read and reports an exhausted one with the wait', async () => {
    stubFetch(() => limited({ 'Retry-After': '4' }));
    const failure = (await zgetFile(env, lib, 'ABCD2345').catch((error: unknown) => error)) as ZoteroError;
    expect(calls).toHaveLength(3);
    expect(failure.status).toBe(429);
    expect(failure.message).toContain('asked for a wait of 4 seconds');
  });

  it('still reports a 404 as its own sentence without retrying', async () => {
    stubFetch(() => new Response('', { status: 404 }));
    await expect(zgetFile(env, lib, 'ABCD2345')).rejects.toThrow(/has no stored file/);
    expect(calls).toHaveLength(1);
  });
});
