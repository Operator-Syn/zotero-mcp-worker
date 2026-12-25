/**
 * The per-tenant render concurrency gate.
 *
 * A Worker is stateless and runs in many isolates, so nothing in module scope
 * can count renders in flight. This Durable Object is one instance per tenant
 * (`idFromName(tenantId)`) and is the only place that count lives: an acquire
 * either reserves a slot or is refused, and a release returns it.
 *
 * The daily cap in `principal.ts` is a different limit with a different remedy:
 * it lifts at the day boundary, this one lifts in seconds. A refusal therefore
 * carries `code: "render_concurrency"` and `Retry-After: 1`, while the daily
 * cap keeps `429` and `code: "daily_cap"`.
 *
 * Two properties make the count safe:
 *   - `blockConcurrencyWhile` makes each read-modify-write of the slot map one
 *     critical section, so two isolates cannot both observe three slots.
 *   - The alarm reclaims a slot with no release older than the longest
 *     plausible render. A Worker killed mid-render must not hold a tenant at
 *     four forever; it is the last resort, not the normal path. A live batch
 *     renews its slot before each entry, so one lease never stays unrenewed
 *     past a single render's bound while later entries still run.
 */

/** `blockConcurrencyWhile` is the documented primitive for this read-modify-write. */
import { DurableObject } from 'cloudflare:workers';

/** Approved per-tenant ceiling: four renders in flight. */
export const RENDER_CONCURRENCY_LIMIT = 4;

/**
 * The longest a render can plausibly hold a slot: `render.ts` bounds one
 * renderer call at 90 seconds, leaving 30 seconds for the record and file
 * requests that precede it on a render request.
 */
export const RENDER_SLOT_TTL_MS = 120_000;

/** The machine-readable code that makes this refusal distinct from the daily cap's. */
export const RENDER_CONCURRENCY_CODE = 'render_concurrency';

/** The queue, not the day: a client backs off for a second, then retries. */
export const RENDER_CONCURRENCY_RETRY_AFTER_SECONDS = 1;

/** One reservation. The id is opaque to the caller and is all a release needs. */
export interface RenderLease {
  id: string;
}

/** Acquired-at instants, keyed by lease id, in Durable Object storage. */
type SlotMap = Record<string, number>;

const SLOTS_KEY = 'slots';

/** Slots at or past the TTL are abandoned; `Date.now()` is the clock for both acquire and alarm. */
function liveOnly(slots: SlotMap, now: number): SlotMap {
  const live: SlotMap = {};
  for (const [id, acquiredAt] of Object.entries(slots)) {
    if (now - acquiredAt < RENDER_SLOT_TTL_MS) live[id] = acquiredAt;
  }
  return live;
}

function earliestExpiry(slots: SlotMap): number | null {
  let earliest: number | null = null;
  for (const acquiredAt of Object.values(slots)) {
    if (earliest === null || acquiredAt < earliest) earliest = acquiredAt;
  }
  return earliest;
}

function sameSlots(left: SlotMap, right: SlotMap): boolean {
  const leftIds = Object.keys(left);
  if (leftIds.length !== Object.keys(right).length) return false;
  return leftIds.every((id) => left[id] === right[id]);
}

/**
 * The 503 a client can tell apart from the daily cap. It extends the Worker's
 * existing `{error}` policy shape with a machine-readable `code`; it does not
 * invent a second envelope.
 */
export function concurrencyRefused(): Response {
  return new Response(
    JSON.stringify({
      error:
        `Render concurrency limit reached: ${RENDER_CONCURRENCY_LIMIT} renders are already in flight for this account. ` +
        `This limit lifts as they finish, so retry after ${RENDER_CONCURRENCY_RETRY_AFTER_SECONDS} second; ` +
        'it does not wait for the daily reset.',
      code: RENDER_CONCURRENCY_CODE,
    }),
    {
      status: 503,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': String(RENDER_CONCURRENCY_RETRY_AFTER_SECONDS),
      },
    },
  );
}

/**
 * Reserve one slot, or `null` when four are already in flight. Never waits.
 * The Durable Object's name is the tenant id, never a library.
 */
export async function acquireRender(env: Env, tenantId: string): Promise<RenderLease | null> {
  return env.RENDER_GATE.get(env.RENDER_GATE.idFromName(tenantId)).acquire();
}

/**
 * Return a slot. Releasing an unknown id is a no-op, so a retried release (or
 * the alarm winning a race with a slow Worker) cannot drive the count below
 * zero.
 */
export async function releaseRender(env: Env, tenantId: string, lease: RenderLease): Promise<void> {
  await env.RENDER_GATE.get(env.RENDER_GATE.idFromName(tenantId)).release(lease.id);
}

/**
 * Refresh a live slot's acquired-at instant, so a long batch of sequential
 * renders keeps its admission past the TTL. A lease already past the TTL is
 * not revived: it has been reclaimed, and reviving it would let two live
 * renders share a count the ceiling exists to bound.
 */
export async function renewRender(env: Env, tenantId: string, lease: RenderLease): Promise<boolean> {
  return env.RENDER_GATE.get(env.RENDER_GATE.idFromName(tenantId)).renew(lease.id);
}

export class RenderGate extends DurableObject<Env> {
  /** `blockConcurrencyWhile` makes the read-modify-write below one critical section. */
  async acquire(): Promise<RenderLease | null> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const stored = (await this.ctx.storage.get<SlotMap>(SLOTS_KEY)) ?? {};
      const live = liveOnly(stored, now);

      if (Object.keys(live).length >= RENDER_CONCURRENCY_LIMIT) {
        // Keep the pruning an abandoned slot needed; the alarm would repeat it.
        if (!sameSlots(live, stored)) await this.persist(live);
        return null;
      }

      const id = crypto.randomUUID();
      live[id] = now;
      await this.persist(live);
      return { id };
    });
  }

  async release(id: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const stored = (await this.ctx.storage.get<SlotMap>(SLOTS_KEY)) ?? {};
      if (stored[id] === undefined) return;
      const remaining = { ...stored };
      delete remaining[id];
      await this.persist(remaining);
    });
  }

  /** Keep a live slot counted for another TTL; `false` means it was already reclaimable. */
  async renew(id: string): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const stored = (await this.ctx.storage.get<SlotMap>(SLOTS_KEY)) ?? {};
      const live = liveOnly(stored, now);
      if (live[id] === undefined) {
        if (!sameSlots(live, stored)) await this.persist(live);
        return false;
      }
      live[id] = now;
      await this.persist(live);
      return true;
    });
  }

  /** Reclaim every slot past its TTL, then arm the next expiry or stand down. */
  override async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const stored = (await this.ctx.storage.get<SlotMap>(SLOTS_KEY)) ?? {};
      const live = liveOnly(stored, now);
      await this.persist(live);
    });
  }

  /** Store the live map and keep the alarm pointed at the earliest expiry. */
  private async persist(slots: SlotMap): Promise<void> {
    if (Object.keys(slots).length === 0) {
      await this.ctx.storage.delete(SLOTS_KEY);
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.put(SLOTS_KEY, slots);
    const earliest = earliestExpiry(slots);
    if (earliest !== null) await this.ctx.storage.setAlarm(earliest + RENDER_SLOT_TTL_MS);
  }
}
