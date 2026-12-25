/**
 * The global render-host queue.
 *
 * `rendergate.ts` answers "may this tenant start a render at all": one Durable
 * Object per tenant, four slots, a refusal in no time. This object answers a
 * different question — "of the renders the tenants were allowed to start, who
 * reaches the host first" — and for that it must be **one instance for the
 * whole deployment**. A renderer that renders one document at a time is shared
 * by every tenant; a queue per tenant cannot see the other tenants, so four
 * tenants each politely inside their own four only queue invisibly at the host.
 *
 * The two limits therefore stay apart and neither replaces the other:
 *
 *   - admission: `RENDER_GATE`, per tenant, refuses the fifth render with
 *     `503 render_concurrency` (see `docs/06-render-concurrency.md`);
 *   - ordering: this object, global, waits for the host and refuses with
 *     `503 render_queue_full` or `503 render_queue_timeout`.
 *
 * The wait, not a spin. `acquire` holds the caller's promise until a `release`
 * grants it or the budget runs out; nothing is polled and no ticket is handed
 * back for the caller to re-ask about. A render already runs for up to 90
 * seconds, and a client gives up before a wait that long, so the budget is 15
 * seconds: a caller that cannot start soon is told so rather than held.
 *
 * Fairness is two rules, and both are needed:
 *
 *   - FIFO, so earlier work is not starved by later work;
 *   - at most `RENDER_QUEUE_TENANT_OUTSTANDING` waiters per tenant, so one
 *     tenant cannot occupy all eight places and a quiet tenant waits behind
 *     work it did not cause.
 *
 * A killed Worker must not hold the host slot forever, so a lease older than
 * `RENDER_QUEUE_TTL_MS` is reclaimed by the alarm — the same reasoning and the
 * same 120 seconds as the per-tenant gate. A live batch renews the host lease
 * before each entry, so a long run of sequential renders is not reclaimed out
 * from under itself; a dead Worker's lease still ages out on the same TTL.
 */

import { DurableObject } from 'cloudflare:workers';

/** The renderer is single-flight on one host: one render at a time. */
export const RENDER_HOST_CONCURRENCY = 1;

/** How many waiters may exist before the queue refuses new work. */
export const RENDER_QUEUE_DEPTH = 8;

/** How long a caller may wait in the queue before it is refused. */
export const RENDER_QUEUE_WAIT_MS = 15_000;

/** At most two waiters per tenant: the mechanism that makes FIFO fair. */
export const RENDER_QUEUE_TENANT_OUTSTANDING = 2;

/**
 * A render can hold the host for 90 seconds (`render.ts` bounds one renderer
 * call) plus 30 for the record and file requests before it. Past that, the
 * Worker that took the slot is treated as dead.
 */
export const RENDER_QUEUE_TTL_MS = 120_000;

/** The queue has no room now; retry when a render finishes. */
export const RENDER_QUEUE_FULL_CODE = 'render_queue_full';

/** The wait budget ran out; retry when the host is less busy. */
export const RENDER_QUEUE_TIMEOUT_CODE = 'render_queue_timeout';

/**
 * Five seconds: long enough that a client is not spinning on a host that
 * renders for tens of seconds, short enough that a freed place is used soon.
 */
export const RENDER_QUEUE_RETRY_AFTER_SECONDS = 5;

/** The queue is global, so its Durable Object name is a constant, never a tenant id. */
export const RENDER_QUEUE_NAME = 'render-queue';

/** The one storage key. Holders and waiters age on the same clock, so they share a record. */
export const RENDER_QUEUE_STATE_KEY = 'queue';

/** One grant of the host. The id is opaque and is all a release needs. */
export interface HostLease {
  id: string;
}

/** Acquired-at instants, keyed by lease id. */
type HolderMap = Record<string, number>;

/** A request waiting for the host. `enqueuedAt` is both its FIFO position and its budget start. */
export interface QueueWaiter {
  id: string;
  tenantId: string;
  enqueuedAt: number;
}

/** Everything the object persists. Waiters are stored so the alarm can settle a wait it did not start. */
export interface RenderQueueState {
  holders: HolderMap;
  waiters: QueueWaiter[];
}

export type RenderQueueRefusalCode = typeof RENDER_QUEUE_FULL_CODE | typeof RENDER_QUEUE_TIMEOUT_CODE;

/** Why the full refusal happened: the queue has no place, or this tenant already holds its two. */
export type RenderQueueRefusalReason = 'depth' | 'tenant';

/** What `acquire` answers. Serializable, because it crosses the Durable Object boundary. */
export type QueueDecision =
  { granted: true; id: string } | { granted: false; code: RenderQueueRefusalCode; reason?: RenderQueueRefusalReason };

/** A lease, or the refusal a client should receive. */
export type HostSlotOutcome = { ok: true; lease: HostLease } | { ok: false; response: Response };

type Settled = { id: string; decision: QueueDecision };

/** What the critical section decides for the request that is currently arriving. */
type AcquireStep = { kind: 'decided'; decision: QueueDecision } | { kind: 'waiting' };

function emptyState(): RenderQueueState {
  return { holders: {}, waiters: [] };
}

/**
 * The 503 a client can tell apart from `render_concurrency` and `daily_cap`.
 * It extends the Worker's `{error}` policy shape with a machine-readable
 * `code`, exactly as the other two refusals do.
 */
export function renderQueueRefused(code: RenderQueueRefusalCode, reason?: RenderQueueRefusalReason): Response {
  let error: string;
  if (code === RENDER_QUEUE_TIMEOUT_CODE) {
    error =
      `Render queue wait timed out after ${RENDER_QUEUE_WAIT_MS / 1000} seconds: the render host was still busy, ` +
      `so nothing was rendered. Retry after ${RENDER_QUEUE_RETRY_AFTER_SECONDS} seconds.`;
  } else if (reason === 'tenant') {
    error =
      `Render queue refused this request: this account already has ${RENDER_QUEUE_TENANT_OUTSTANDING} renders waiting, ` +
      `the most one account may hold. Nothing was rendered; retry after ${RENDER_QUEUE_RETRY_AFTER_SECONDS} seconds, ` +
      'when one of them starts.';
  } else {
    error =
      `Render queue is full: ${RENDER_QUEUE_DEPTH} renders are already waiting to start. Nothing was rendered; ` +
      `retry after ${RENDER_QUEUE_RETRY_AFTER_SECONDS} seconds, when a queue place frees.`;
  }

  return new Response(JSON.stringify({ error, code }), {
    status: 503,
    headers: {
      'Content-Type': 'application/json',
      'Retry-After': String(RENDER_QUEUE_RETRY_AFTER_SECONDS),
    },
  });
}

/**
 * Wait for the host, then hand back a lease. Never polls: the Durable Object
 * holds this promise until a release grants it or the budget expires.
 */
export async function acquireHostSlot(env: Env, tenantId: string): Promise<HostSlotOutcome> {
  const decision = await env.RENDER_QUEUE.get(env.RENDER_QUEUE.idFromName(RENDER_QUEUE_NAME)).acquire(tenantId);
  if (decision.granted) return { ok: true, lease: { id: decision.id } };
  return { ok: false, response: renderQueueRefused(decision.code, decision.reason) };
}

/** Return the host. Releasing an unknown id is a no-op; the alarm already reclaimed it. */
export async function releaseHostSlot(env: Env, lease: HostLease): Promise<void> {
  await env.RENDER_QUEUE.get(env.RENDER_QUEUE.idFromName(RENDER_QUEUE_NAME)).release(lease.id);
}

/**
 * Refresh a live host lease's acquired-at instant. A lease already past the TTL
 * is not revived: it has been reclaimed and may already belong to another
 * tenant, so `false` tells the caller the host was taken over.
 */
export async function renewHostSlot(env: Env, lease: HostLease): Promise<boolean> {
  return env.RENDER_QUEUE.get(env.RENDER_QUEUE.idFromName(RENDER_QUEUE_NAME)).renew(lease.id);
}

export class RenderQueue extends DurableObject<Env> {
  /**
   * The resolvers of the requests this instance is holding. A resolved entry
   * also proves its request is still alive: after an eviction the promise
   * behind a persisted waiter is gone, and `drain` discards that waiter rather
   * than leasing the host to nobody.
   */
  private readonly pending = new Map<string, (decision: QueueDecision) => void>();

  /**
   * Grant if the host is idle; otherwise queue, or refuse when the queue has no
   * place for this request. `blockConcurrencyWhile` makes the read-modify-write
   * of holders and waiters one critical section, so two isolates cannot both
   * see a free host.
   */
  async acquire(tenantId: string): Promise<QueueDecision> {
    const { promise: waiting, resolve } = Promise.withResolvers<QueueDecision>();

    const step = await this.ctx.blockConcurrencyWhile(async (): Promise<AcquireStep> => {
      const now = Date.now();
      const state = await this.load(now);

      // Work already queued goes first, so a newcomer cannot jump the line.
      const settled = this.expire(state, now).concat(this.drain(state, now));

      let answer: AcquireStep;
      if (state.waiters.length === 0 && Object.keys(state.holders).length < RENDER_HOST_CONCURRENCY) {
        const id = crypto.randomUUID();
        state.holders[id] = now;
        answer = { kind: 'decided', decision: { granted: true, id } };
      } else if (state.waiters.length >= RENDER_QUEUE_DEPTH) {
        const decision: QueueDecision = { granted: false, code: RENDER_QUEUE_FULL_CODE, reason: 'depth' };
        answer = { kind: 'decided', decision };
      } else if (
        state.waiters.filter((waiter) => waiter.tenantId === tenantId).length >= RENDER_QUEUE_TENANT_OUTSTANDING
      ) {
        const decision: QueueDecision = { granted: false, code: RENDER_QUEUE_FULL_CODE, reason: 'tenant' };
        answer = { kind: 'decided', decision };
      } else {
        const id = crypto.randomUUID();
        // Registering inside the critical section closes the race with a
        // release that could grant this waiter before the caller resumes.
        this.pending.set(id, resolve);
        state.waiters.push({ id, tenantId, enqueuedAt: now });
        answer = { kind: 'waiting' };
      }

      await this.persist(state);
      for (const entry of settled) this.settle(entry.id, entry.decision);
      return answer;
    });

    return step.kind === 'waiting' ? waiting : step.decision;
  }

  /** Return the host, then hand it to the oldest waiter. */
  async release(id: string): Promise<void> {
    const settled = await this.ctx.blockConcurrencyWhile(async (): Promise<Settled[]> => {
      const now = Date.now();
      const state = await this.load(now);
      delete state.holders[id];
      const decided = this.expire(state, now).concat(this.drain(state, now));
      await this.persist(state);
      return decided;
    });

    for (const entry of settled) this.settle(entry.id, entry.decision);
  }

  /** Keep a live holder counted for another TTL; `false` means it was already reclaimable. */
  async renew(id: string): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async (): Promise<boolean> => {
      const now = Date.now();
      const state = await this.load(now);
      const acquiredAt = state.holders[id];
      if (acquiredAt === undefined) return false;
      state.holders[id] = now;
      await this.persist(state);
      return true;
    });
  }

  /**
   * The backstop for a Worker killed mid-render, and the only clock that ends
   * a wait: reclaim every holder past its TTL, expire every waiter past its
   * budget, then start whatever the reclaim made room for.
   */
  override async alarm(): Promise<void> {
    const settled = await this.ctx.blockConcurrencyWhile(async (): Promise<Settled[]> => {
      const now = Date.now();
      const state = await this.load(now);
      const decided = this.expire(state, now).concat(this.drain(state, now));
      await this.persist(state);
      return decided;
    });

    for (const entry of settled) this.settle(entry.id, entry.decision);
  }

  /** Read the state, dropping holders older than the TTL. The alarm persists the pruning. */
  private async load(now: number): Promise<RenderQueueState> {
    const stored = (await this.ctx.storage.get<RenderQueueState>(RENDER_QUEUE_STATE_KEY)) ?? emptyState();
    const holders: HolderMap = {};
    for (const [id, acquiredAt] of Object.entries(stored.holders)) {
      if (now - acquiredAt < RENDER_QUEUE_TTL_MS) holders[id] = acquiredAt;
    }
    return { holders, waiters: stored.waiters };
  }

  /** Remove waiters whose budget has run out, as a refusal rather than a silent drop. */
  private expire(state: RenderQueueState, now: number): Settled[] {
    const expired: Settled[] = [];
    const kept: QueueWaiter[] = [];
    for (const waiter of state.waiters) {
      if (now - waiter.enqueuedAt >= RENDER_QUEUE_WAIT_MS) {
        expired.push({ id: waiter.id, decision: { granted: false, code: RENDER_QUEUE_TIMEOUT_CODE } });
      } else {
        kept.push(waiter);
      }
    }
    state.waiters = kept;
    return expired;
  }

  /**
   * Grant free host slots to waiters in FIFO order.
   *
   * The oldest waiter is always eligible: the per-tenant outstanding limit is
   * enforced when a waiter is **enqueued**, and granting only ever lowers a
   * tenant's outstanding count, so no later edit needs to skip a waiter and
   * silently break fairness.
   */
  private drain(state: RenderQueueState, now: number): Settled[] {
    const granted: Settled[] = [];
    while (state.waiters.length > 0 && Object.keys(state.holders).length < RENDER_HOST_CONCURRENCY) {
      const waiter = state.waiters.shift();
      if (waiter === undefined) break;

      // No resolver means the awaiting request is gone (the object was evicted
      // and the caller's RPC failed with it); leasing to it would hold the host
      // for the TTL for nothing.
      if (!this.pending.has(waiter.id)) continue;

      state.holders[waiter.id] = now;
      granted.push({ id: waiter.id, decision: { granted: true, id: waiter.id } });
    }
    return granted;
  }

  /** Resolve the waiting request, if it is still there. A settled entry is dropped from the queue already. */
  private settle(id: string, decision: QueueDecision): void {
    const resolve = this.pending.get(id);
    if (resolve === undefined) return;
    this.pending.delete(id);
    resolve(decision);
  }

  /** Store the state and keep the alarm at the next expiry or wait deadline. */
  private async persist(state: RenderQueueState): Promise<void> {
    if (Object.keys(state.holders).length === 0 && state.waiters.length === 0) {
      await this.ctx.storage.delete(RENDER_QUEUE_STATE_KEY);
      await this.ctx.storage.deleteAlarm();
      return;
    }

    await this.ctx.storage.put(RENDER_QUEUE_STATE_KEY, state);

    let next: number | null = null;
    for (const acquiredAt of Object.values(state.holders)) {
      const expiry = acquiredAt + RENDER_QUEUE_TTL_MS;
      if (next === null || expiry < next) next = expiry;
    }
    for (const waiter of state.waiters) {
      const deadline = waiter.enqueuedAt + RENDER_QUEUE_WAIT_MS;
      if (next === null || deadline < next) next = deadline;
    }

    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }
}
