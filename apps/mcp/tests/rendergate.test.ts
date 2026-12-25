import { env, reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireRender,
  RENDER_CONCURRENCY_LIMIT,
  RENDER_SLOT_TTL_MS,
  type RenderLease,
  releaseRender,
  renewRender,
} from '../src/rendergate';

/**
 * The per-tenant render gate, against the real Durable Object binding.
 *
 * Every case names the leak it would miss. The count is a literal four, not
 * the exported constant, so raising the limit kills this test rather than
 * moving its expectation with it. The two tenants use the production
 * `acquireRender`/`releaseRender` seam, not ad-hoc stubs, so a shared
 * `idFromName` is caught here rather than in production.
 */

/**
 * a Durable Object alarm is judged by the runtime's real clock, so this anchor sits
 * far in the future: one near "now" leaves the armed alarm overdue and fired by
 * itself mid-test, deleting the alarm the test then tries to run.
 */
const now = () => new Date('2099-01-01T00:00:00.000Z');

/** Acquire exactly four, asserting each one succeeded, and return the leases. */
async function holdFour(tenantId: string): Promise<RenderLease[]> {
  const leases: RenderLease[] = [];
  for (let index = 0; index < 4; index += 1) {
    const lease = await acquireRender(env, tenantId);
    expect(lease).not.toBeNull();
    if (lease !== null) leases.push(lease);
  }
  return leases;
}

beforeEach(async () => {
  await reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the render gate', () => {
  it('admits four renders and refuses the fifth', async () => {
    // The approved ceiling is four, pinned as literals: a test written against
    // the constant would move with a mutation instead of catching it.
    expect(RENDER_CONCURRENCY_LIMIT).toBe(4);
    const leases = await holdFour('tenant-four');
    expect(leases).toHaveLength(4);

    expect(await acquireRender(env, 'tenant-four')).toBeNull();
  });

  it('is a count of renders in flight, not a lifetime budget', async () => {
    const leases = await holdFour('tenant-release');
    const [first] = leases;
    expect(first).toBeDefined();
    if (first === undefined) throw new Error('expected a first lease');

    await releaseRender(env, 'tenant-release', first);

    expect(await acquireRender(env, 'tenant-release')).not.toBeNull();
    // Releasing an id that is not held is a no-op: it cannot free someone
    // else's slot or drive the count below zero. Four are held again after the
    // acquire above, so the next one is refused.
    await releaseRender(env, 'tenant-release', first);
    expect(await acquireRender(env, 'tenant-release')).toBeNull();
  });

  it('keeps each tenant at four independently', async () => {
    const tenantA = await holdFour('tenant-a');
    const tenantB = await holdFour('tenant-b');
    expect(tenantA).toHaveLength(4);
    expect(tenantB).toHaveLength(4);

    expect(await acquireRender(env, 'tenant-a')).toBeNull();
    expect(await acquireRender(env, 'tenant-b')).toBeNull();

    // A release for one tenant is not a release for the other.
    const [first] = tenantA;
    if (first === undefined) throw new Error('expected a first lease');
    await releaseRender(env, 'tenant-a', first);
    expect(await acquireRender(env, 'tenant-a')).not.toBeNull();
    expect(await acquireRender(env, 'tenant-b')).toBeNull();
  });

  it('reclaims a slot abandoned without a release once it is past the TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now());

    await holdFour('tenant-abandoned');
    expect(await acquireRender(env, 'tenant-abandoned')).toBeNull();

    // No release: the Worker that acquired the slots is treated as dead once
    // the longest plausible render has passed.
    vi.setSystemTime(new Date(now().getTime() + RENDER_SLOT_TTL_MS));
    const gate = env.RENDER_GATE.get(env.RENDER_GATE.idFromName('tenant-abandoned'));
    expect(await runDurableObjectAlarm(gate)).toBe(true);

    // The alarm itself did the reclaim, not the next acquire's lazy prune: its
    // durable state is empty afterwards, and the tenant can render again.
    const leftover = await runInDurableObject(gate, async (_instance, state) => [
      ...(await state.storage.list()).keys(),
    ]);
    expect(leftover).toEqual([]);
    expect(await acquireRender(env, 'tenant-abandoned')).not.toBeNull();
  });

  it('keeps a renewed slot counted past the TTL but cannot revive an expired one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now());

    const leases = await holdFour('tenant-renewed');
    // Renew shortly before the first expiry: this is the refresh a batched
    // entry makes between sequential renders.
    vi.setSystemTime(new Date(now().getTime() + RENDER_SLOT_TTL_MS - 10_000));
    for (const lease of leases) expect(await renewRender(env, 'tenant-renewed', lease)).toBe(true);

    // Past the original TTL, still at four because the renewal restarted it.
    vi.setSystemTime(new Date(now().getTime() + RENDER_SLOT_TTL_MS + 20_000));
    expect(await acquireRender(env, 'tenant-renewed')).toBeNull();

    // Once the renewed lease is itself past the TTL it is reclaimable, and a
    // late renewal is refused rather than reviving a lease that was reclaimed.
    vi.setSystemTime(new Date(now().getTime() + RENDER_SLOT_TTL_MS * 3));
    const [first] = leases;
    if (first === undefined) throw new Error('expected a first lease');
    expect(await renewRender(env, 'tenant-renewed', first)).toBe(false);
    expect(await acquireRender(env, 'tenant-renewed')).not.toBeNull();
  });
});
