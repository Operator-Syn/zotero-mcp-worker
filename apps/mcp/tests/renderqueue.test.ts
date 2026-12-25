import { env, reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { acquireRender } from '../src/rendergate';
import {
  acquireHostSlot,
  type HostLease,
  type HostSlotOutcome,
  RENDER_HOST_CONCURRENCY,
  RENDER_QUEUE_DEPTH,
  RENDER_QUEUE_FULL_CODE,
  RENDER_QUEUE_NAME,
  RENDER_QUEUE_STATE_KEY,
  RENDER_QUEUE_TENANT_OUTSTANDING,
  RENDER_QUEUE_TIMEOUT_CODE,
  RENDER_QUEUE_TTL_MS,
  RENDER_QUEUE_WAIT_MS,
  type RenderQueueState,
  releaseHostSlot,
  renewHostSlot,
} from '../src/renderqueue';
import { resetSchema, seed, tenantA } from './helpers/isolation';

/**
 * The global render-host queue, against the real Durable Object binding.
 *
 * Every case names the mistake it would catch. The limits that a mutation is
 * expected to move are pinned as literals — one host, eight places, two per
 * tenant, 45 seconds — so raising a constant kills a test instead of moving
 * its expectation with it.
 *
 * The queue is one instance for the whole deployment (`idFromName('render-queue')`),
 * so `reset()` between cases is what keeps one test's waiters out of the next.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const testEnv = env as unknown as Env;

function tenancyEnv(): Env {
  return { ...testEnv, TENANCY_MODE: 'on' } as unknown as Env;
}

function queueObject(): DurableObjectStub {
  return testEnv.RENDER_QUEUE.get(testEnv.RENDER_QUEUE.idFromName(RENDER_QUEUE_NAME));
}

async function queueState(): Promise<RenderQueueState> {
  return runInDurableObject(queueObject(), async (_instance, state) => {
    return (await state.storage.get<RenderQueueState>(RENDER_QUEUE_STATE_KEY)) ?? { holders: {}, waiters: [] };
  });
}

function leaseOf(outcome: HostSlotOutcome): HostLease {
  if (!outcome.ok) throw new Error(`expected a host lease, got ${outcome.response.status}`);
  return outcome.lease;
}

interface Refusal {
  status: number;
  code?: string;
  error?: string;
  retryAfter: string | null;
}

/** Narrow a refusal body field by field: the response is a boundary, not a typed value. */
async function refusalFields(response: Response): Promise<Refusal> {
  const body: unknown = await response.json();
  const fields: { code?: string; error?: string } = {};
  if (typeof body === 'object' && body !== null) {
    if ('code' in body && typeof body.code === 'string') fields.code = body.code;
    if ('error' in body && typeof body.error === 'string') fields.error = body.error;
  }
  return { status: response.status, ...fields, retryAfter: response.headers.get('Retry-After') };
}

async function refusalOf(outcome: HostSlotOutcome): Promise<Refusal> {
  if (outcome.ok) throw new Error('expected a refusal, got a host lease');
  return refusalFields(outcome.response);
}

/** Ask for the host and leave the request waiting; the call itself is the subject in most cases. */
function waitingOn(tenantId: string): Promise<HostSlotOutcome> {
  const pending = acquireHostSlot(testEnv, tenantId);
  // Some cases deliberately never settle these; a rejection during `reset()`
  // must not surface as an unhandled rejection in another test.
  pending.catch(() => {});
  return pending;
}

/**
 * Poll until the queue reaches the expected state. This is the test waiting for
 * the Durable Object to process an RPC that is deliberately never answered, so
 * the duration is the signal, not a sleep: it returns on the first observation
 * and only a real defect spends the full second.
 */
async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 5);
    await promise;
  }
  throw new Error('condition never held');
}

const renderRequest = (token: string): Request =>
  new Request('https://example.com/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'zotero_pdf_pages', arguments: { attachmentKey: 'AAAA' } },
    }),
  });

beforeEach(async () => {
  await reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the render host queue', () => {
  it('makes a second tenant wait for the host, and grants it when the first releases', async () => {
    // One host: the second request cannot be granted while the first holds it.
    expect(RENDER_HOST_CONCURRENCY).toBe(1);

    const held = leaseOf(await acquireHostSlot(testEnv, 'tenant-a'));
    const second = waitingOn('tenant-b');
    const third = waitingOn('tenant-c');
    // Both are in the queue, so neither was granted while A held the host.
    await eventually(async () => (await queueState()).waiters.length === 2);
    expect(Object.keys((await queueState()).holders)).toHaveLength(1);

    await releaseHostSlot(testEnv, held);

    // FIFO: B asked before C, so B is the request the release grants.
    const granted = await Promise.race([second.then(() => 'tenant-b' as const), third.then(() => 'tenant-c' as const)]);
    expect(granted).toBe('tenant-b');

    const leaseB = leaseOf(await second);
    await releaseHostSlot(testEnv, leaseB);

    // The release only frees one place, and C is next.
    expect((await third).ok).toBe(true);
  });

  it('holds one tenant to two waiters, so a quiet tenant is served behind it', async () => {
    expect(RENDER_QUEUE_TENANT_OUTSTANDING).toBe(2);

    const held = leaseOf(await acquireHostSlot(testEnv, 'tenant-a'));
    const a1 = waitingOn('tenant-a');
    const a2 = waitingOn('tenant-a');
    const quiet = waitingOn('tenant-b');
    // A's two waiters and B's one place: all three were accepted.
    await eventually(async () => (await queueState()).waiters.length === 3);

    // A's third request is refused: it cannot fill the queue with its own work.
    const a3 = await refusalOf(await acquireHostSlot(testEnv, 'tenant-a'));
    expect(a3.status).toBe(503);
    expect(a3.code).toBe(RENDER_QUEUE_FULL_CODE);
    expect(a3.error).toContain('this account already has 2 renders waiting');

    // A's two waiters and then B, in that order: A's third never joined the
    // queue, so B is not pushed behind it.
    await releaseHostSlot(testEnv, held);
    const first = leaseOf(await a1);
    await releaseHostSlot(testEnv, first);
    const second = leaseOf(await a2);
    await releaseHostSlot(testEnv, second);
    expect((await quiet).ok).toBe(true);
  });

  it('refuses the ninth waiter immediately instead of accepting work it cannot start', async () => {
    expect(RENDER_QUEUE_DEPTH).toBe(8);

    const held = leaseOf(await acquireHostSlot(testEnv, 'tenant-holder'));
    for (const tenantId of ['tenant-1', 'tenant-2', 'tenant-3', 'tenant-4']) {
      waitingOn(tenantId);
      waitingOn(tenantId);
    }
    await eventually(async () => (await queueState()).waiters.length === 8);

    // No alarm is run, so a request that was accepted would still be pending.
    // The refusal therefore has to be the depth check, not the wait budget.
    const refused = await refusalOf(await acquireHostSlot(testEnv, 'tenant-9'));
    expect(refused.status).toBe(503);
    expect(refused.code).toBe(RENDER_QUEUE_FULL_CODE);
    expect(refused.error).toContain('8 renders are already waiting');
    expect(refused.retryAfter).toBe('5');

    await releaseHostSlot(testEnv, held);
  });

  it('refuses a waiter at the wait budget and removes it from the queue', async () => {
    expect(RENDER_QUEUE_WAIT_MS).toBe(15_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2099-01-01T00:00:00.000Z');
    vi.setSystemTime(start);

    const held = leaseOf(await acquireHostSlot(testEnv, 'tenant-a'));
    const waiter = waitingOn('tenant-b');
    await eventually(async () => (await queueState()).waiters.length === 1);

    vi.setSystemTime(new Date(start.getTime() + 15_000));
    expect(await runDurableObjectAlarm(queueObject())).toBe(true);

    const refused = await refusalOf(await waiter);
    expect(refused.status).toBe(503);
    expect(refused.code).toBe(RENDER_QUEUE_TIMEOUT_CODE);
    expect(refused.error).toContain('timed out after 15 seconds');
    expect(refused.retryAfter).toBe('5');

    // Not merely refused: the entry left the queue, so it cannot be granted
    // later and cannot hold a place against another tenant.
    expect((await queueState()).waiters).toHaveLength(0);

    await releaseHostSlot(testEnv, held);
  });

  it('never leases the host to more than one render at a time', async () => {
    expect(RENDER_HOST_CONCURRENCY).toBe(1);

    const first = leaseOf(await acquireHostSlot(testEnv, 'tenant-one'));
    const second = waitingOn('tenant-two');
    const third = waitingOn('tenant-three');

    // Both later requests are in flight, and exactly one lease exists.
    await eventually(async () => (await queueState()).waiters.length === 2);
    expect(Object.keys((await queueState()).holders)).toHaveLength(1);

    await releaseHostSlot(testEnv, first);
    const next = leaseOf(await second);
    await releaseHostSlot(testEnv, next);
    expect((await third).ok).toBe(true);
  });

  it('reclaims a lease held past the TTL and serves the request waiting behind it', async () => {
    expect(RENDER_QUEUE_TTL_MS).toBe(120_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2099-01-01T00:00:00.000Z');
    vi.setSystemTime(start);

    // No release: the Worker that took the host is treated as dead after the TTL.
    leaseOf(await acquireHostSlot(testEnv, 'tenant-abandoned'));

    // The waiter arrives before the TTL, so its own budget outlives the reclaim.
    vi.setSystemTime(new Date(start.getTime() + 119_000));
    const waiter = waitingOn('tenant-next');
    await eventually(async () => (await queueState()).waiters.length === 1);

    vi.setSystemTime(new Date(start.getTime() + 121_000));
    expect(await runDurableObjectAlarm(queueObject())).toBe(true);

    // The alarm did both halves: it dropped the abandoned lease and handed the
    // host to the request that was waiting.
    expect((await waiter).ok).toBe(true);
    const state = await queueState();
    expect(state.waiters).toHaveLength(0);
    expect(Object.keys(state.holders)).toHaveLength(1);
  });

  it('keeps a renewed host lease past the TTL, and cannot revive an expired one', async () => {
    expect(RENDER_QUEUE_TTL_MS).toBe(120_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2099-01-01T00:00:00.000Z');
    vi.setSystemTime(start);

    const held = leaseOf(await acquireHostSlot(testEnv, 'tenant-renewed'));
    // Renew shortly before the first expiry, as a batched entry does.
    vi.setSystemTime(new Date(start.getTime() + RENDER_QUEUE_TTL_MS - 10_000));
    expect(await renewHostSlot(testEnv, held)).toBe(true);

    // Past the original TTL the renewal still holds the one host, so the next
    // tenant waits instead of being granted it.
    vi.setSystemTime(new Date(start.getTime() + RENDER_QUEUE_TTL_MS + 10_000));
    const waiter = waitingOn('tenant-second');
    await eventually(async () => (await queueState()).waiters.length === 1);
    expect(Object.keys((await queueState()).holders)).toEqual([held.id]);

    await releaseHostSlot(testEnv, held);
    const next = leaseOf(await waiter);
    await releaseHostSlot(testEnv, next);

    // A lease left past the TTL is already reclaimable; a late renewal is
    // refused rather than reviving it behind the queue's back.
    const stale = leaseOf(await acquireHostSlot(testEnv, 'tenant-stale'));
    vi.setSystemTime(new Date(start.getTime() + RENDER_QUEUE_TTL_MS * 3));
    expect(await renewHostSlot(testEnv, stale)).toBe(false);
  });
});

describe('admission stays ahead of ordering', () => {
  it('refuses a fifth render with render_concurrency, before the queue is asked', async () => {
    await resetSchema();
    await seed(tenantA({ writesOptIn: true }));
    const runtime = tenancyEnv();
    for (let index = 0; index < 4; index += 1) {
      expect(await acquireRender(runtime, 'tenant-a')).not.toBeNull();
    }

    const response = await worker.fetch(renderRequest('token-tenant-a'), runtime, CTX);

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('1');
    expect((await refusalFields(response)).code).toBe('render_concurrency');

    // The queue is a later layer: a per-tenant refusal never reaches it.
    const state = await queueState();
    expect(state.holders).toEqual({});
    expect(state.waiters).toEqual([]);
  });

  it('returns the per-tenant slot when the queue refuses, so a busy host does not starve the tenant', async () => {
    await resetSchema();
    await seed(tenantA({ writesOptIn: true }));
    const runtime = tenancyEnv();

    leaseOf(await acquireHostSlot(runtime, 'tenant-holder'));
    for (const tenantId of ['tenant-1', 'tenant-2', 'tenant-3', 'tenant-4']) {
      waitingOn(tenantId);
      waitingOn(tenantId);
    }
    await eventually(async () => (await queueState()).waiters.length === 8);

    const response = await worker.fetch(renderRequest('token-tenant-a'), runtime, CTX);

    expect(response.status).toBe(503);
    expect((await refusalFields(response)).code).toBe(RENDER_QUEUE_FULL_CODE);

    // The gate slot came back with the refusal: all four are free again. A leak
    // here would hold tenant-a at four until the alarm and turn a queue wait
    // into that tenant's own render_concurrency.
    for (let index = 0; index < 4; index += 1) {
      expect(await acquireRender(runtime, 'tenant-a')).not.toBeNull();
    }
  });
});
