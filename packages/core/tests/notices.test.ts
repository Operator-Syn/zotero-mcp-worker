import { env } from 'cloudflare:test';
import {
  BOOST_NOTICE_WINDOWS,
  boostNotice,
  consumeUsage,
  crossedBoostThresholds,
  crossedUsageThresholds,
  effectiveLimits,
  type SpokenNotice,
  TenantsRepository,
  USAGE_DAILY_CAP,
  USAGE_NOTICE_SPENT,
  usageDay,
  usageNotice,
} from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../migrations/0001_tenants.sql?raw';
import migration0003 from '../migrations/0003_tenant_boost.sql?raw';
import migration0006 from '../migrations/0006_usage_rate.sql?raw';
import migration0014 from '../migrations/0014_usage_notices.sql?raw';

/**
 * Usage notices (#109): the threshold arithmetic and the one write. Every case
 * drives the real charge (`consumeUsage`) and then asks for the notice with the
 * charge's own numbers, on an explicit clock, so what is proved is what the
 * gate does.
 */

const db = env.DB;
const TENANT = 'tenant-a';
const DAY_ONE = new Date('2026-12-19T09:00:00.000Z');
const DAY_TWO = new Date('2026-12-20T09:00:00.000Z');

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

const repo = () => new TenantsRepository(db);

/** Charge one read at `now` and return the sentence the gate would append, if any. */
async function readAt(now: Date, boostUntil: number | null = null): Promise<string | null> {
  return (await spokenAt(now, boostUntil))?.text ?? null;
}

/** The same call, keeping the whole answer: the threshold and cycle as well as the sentence. */
async function spokenAt(now: Date, boostUntil: number | null = null): Promise<SpokenNotice | null> {
  const decision = await consumeUsage(db, TENANT, 'read', now, effectiveLimits(boostUntil, now));
  if (!decision.allowed) throw new Error('the charge was refused');
  return usageNotice(db, {
    tenantId: TENANT,
    day: usageDay(now),
    used: decision.used,
    limit: decision.limit,
    resetAt: decision.resetAt,
    now,
  });
}

async function rows(): Promise<number[]> {
  const found = await db
    .prepare('SELECT threshold FROM usage_notices WHERE tenant_id = ? ORDER BY threshold')
    .bind(TENANT)
    .all<{ threshold: number }>();
  return found.results.map((row) => row.threshold);
}

beforeEach(async () => {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS usage_notices'),
    db.prepare('DROP TABLE IF EXISTS usage_rate'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  await db.batch(
    [
      ...statements(migration0001),
      ...statements(migration0003),
      ...statements(migration0006),
      ...statements(migration0014),
    ].map((sql) => db.prepare(sql)),
  );
  const account = await repo().createAccount({ authIssuer: 'https://auth.example', authSubject: 'subject-a' });
  await repo().createTenant({ id: TENANT, accountId: account.id });
});

describe('usage notices', () => {
  it('says nothing and writes nothing at 40%', async () => {
    await repo().incrementUsage(TENANT, 3_999, DAY_ONE);

    expect(await readAt(DAY_ONE)).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('announces 50% exactly once, with one row', async () => {
    await repo().incrementUsage(TENANT, 5_499, DAY_ONE);

    expect(await readAt(DAY_ONE)).toBe(
      "You have used 50% of today's allowance (5,500 of 10,000). It resets at 2026-12-20T00:00:00.000Z.",
    );
    expect(await rows()).toEqual([50]);
  });

  it('counts exactly half as crossed, and one unit short as not', async () => {
    expect(crossedUsageThresholds(5_000, USAGE_DAILY_CAP)).toEqual([50]);
    expect(crossedUsageThresholds(4_999, USAGE_DAILY_CAP)).toEqual([]);
  });

  it('is silent on a second call the same day', async () => {
    await repo().incrementUsage(TENANT, 5_499, DAY_ONE);
    await readAt(DAY_ONE);

    expect(await readAt(DAY_ONE)).toBeNull();
    expect(await rows()).toEqual([50]);
  });

  it('collapses a jump from 40% to 92% into one sentence and three rows', async () => {
    await repo().incrementUsage(TENANT, 4_000, DAY_ONE);
    await repo().incrementUsage(TENANT, 5_199, DAY_ONE);

    expect(await readAt(DAY_ONE)).toBe(
      "You have used 90% of today's allowance (9,200 of 10,000). It resets at 2026-12-20T00:00:00.000Z.",
    );
    expect(await rows()).toEqual([50, 75, 90]);
    expect(await readAt(DAY_ONE)).toBeNull();
  });

  it('speaks the spent sentence on the charge that leaves remaining === 0, and only then', async () => {
    await repo().incrementUsage(TENANT, USAGE_DAILY_CAP - 2, DAY_ONE);

    expect(await readAt(DAY_ONE)).toContain('90%');
    expect(await readAt(DAY_ONE)).toBe(
      "That used the last of today's allowance. Calls are refused until 2026-12-20T00:00:00.000Z.",
    );
    expect(await rows()).toEqual([50, 75, 90, 100]);
    const next = await consumeUsage(db, TENANT, 'read', DAY_ONE);
    expect(next.allowed).toBe(false);
  });

  it('never claims the pool is spent while a charge still fits', async () => {
    // 3 left: a render is refused, a read is not. 9,997 is 99.97% and still not "spent".
    await repo().incrementUsage(TENANT, USAGE_DAILY_CAP - 4, DAY_ONE);

    const sentence = await readAt(DAY_ONE);
    expect(sentence).toContain('90%');
    expect(await rows()).toEqual([50, 75, 90]);
    expect(crossedUsageThresholds(9_997, USAGE_DAILY_CAP)).not.toContain(100);
    const render = await consumeUsage(db, TENANT, 'render', DAY_ONE);
    expect(render.allowed).toBe(false);
    expect(await rows()).toEqual([50, 75, 90]);
  });

  it('speaks the same thresholds again when the day rolls over', async () => {
    await repo().incrementUsage(TENANT, 5_499, DAY_ONE);
    await readAt(DAY_ONE);
    await repo().incrementUsage(TENANT, 5_499, DAY_TWO);

    expect(await readAt(DAY_TWO)).toContain('50%');
    const cycles = await db
      .prepare('SELECT cycle_key FROM usage_notices ORDER BY cycle_key')
      .all<{ cycle_key: string }>();
    expect(cycles.results.map((row) => row.cycle_key)).toEqual(['2026-12-19', '2026-12-20']);
  });

  it('does not re-announce a threshold when a boost moves the limit mid-day', async () => {
    await repo().incrementUsage(TENANT, 7_499, DAY_ONE);
    expect(await readAt(DAY_ONE)).toContain('75%');

    const boostUntil = DAY_ONE.getTime() + 86_400_000;
    // 7,501 of 20,000 is 37%: nothing crossed.
    expect(await readAt(DAY_ONE, boostUntil)).toBeNull();
    // Climbing back through 50% and 75% of the doubled limit announces what is new there, once.
    await repo().incrementUsage(TENANT, 7_500, DAY_ONE);
    expect(await readAt(DAY_ONE, boostUntil)).toBeNull();
    expect(await rows()).toEqual([50, 75]);
  });
});

/**
 * Boost notices (#109): the same mechanism, asked about a donation instead of a
 * day. The cycle is the boost's own end instant, so these cases are about what
 * a second donation does rather than what a new day does.
 */
describe('boost notices', () => {
  /** The instant the boost ends: noon UTC on 2026-12-26, so the date is unambiguous. */
  const ENDS = Date.parse('2026-12-26T12:00:00.000Z');
  const DAY = 86_400_000;

  /** Ask for the boost sentence at `now`, with `boostUntil` defaulting to ENDS. */
  const spoken = (now: Date, boostUntil: number | null = ENDS): Promise<SpokenNotice | null> =>
    boostNotice(db, { tenantId: TENANT, boostUntil, now });
  const at = async (now: Date, boostUntil: number | null = ENDS): Promise<string | null> =>
    (await spoken(now, boostUntil))?.text ?? null;

  it('says nothing, and writes nothing, for a tenant that never donated', async () => {
    expect(await at(DAY_ONE, null)).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('says nothing eight days out and speaks at exactly seven', async () => {
    const eightDays = new Date(ENDS - 8 * DAY);
    const sevenDays = new Date(ENDS - 7 * DAY);

    expect(crossedBoostThresholds(ENDS, eightDays)).toEqual([]);
    expect(await at(eightDays)).toBeNull();
    expect(await rows()).toEqual([]);

    expect(crossedBoostThresholds(ENDS, sevenDays)).toEqual([BOOST_NOTICE_WINDOWS[0]]);
    expect(await at(sevenDays)).toBe('Your donor boost ends on 2026-12-26. Limits return to the base rate after that.');
    expect(await rows()).toEqual([BOOST_NOTICE_WINDOWS[0]]);
  });

  it('speaks once per window even across many calls', async () => {
    const fiveDays = new Date(ENDS - 5 * DAY);
    const threeDays = new Date(ENDS - 3 * DAY);
    const lastDay = new Date(ENDS - DAY / 2);

    expect(await at(fiveDays)).not.toBeNull();
    expect(await at(new Date(fiveDays.getTime() + 60_000))).toBeNull();

    expect(await at(threeDays)).not.toBeNull();
    expect(await at(threeDays)).toBeNull();

    expect(await at(lastDay)).not.toBeNull();
    expect(await at(lastDay)).toBeNull();

    expect(await rows()).toEqual([...BOOST_NOTICE_WINDOWS].sort((a, b) => a - b));
  });

  it('speaks one sentence, not three, when a tenant comes back with hours left', async () => {
    const hoursLeft = new Date(ENDS - 2 * 3_600_000);

    expect(crossedBoostThresholds(ENDS, hoursLeft)).toHaveLength(3);
    expect(await at(hoursLeft)).toBe('Your donor boost ends on 2026-12-26. Limits return to the base rate after that.');
    // All three recorded by the one write, so none of them trails the sentence.
    expect(await rows()).toHaveLength(3);
  });

  it('speaks again for a second donation, because the cycle is the end instant', async () => {
    const fiveDays = new Date(ENDS - 5 * DAY);
    expect(await at(fiveDays)).not.toBeNull();
    // The same clock, a boost extended by two days: still seven days out, so the
    // week window is crossed again — a different cycle, so it speaks again.
    const extended = ENDS + 2 * DAY;

    const again = (await boostNotice(db, { tenantId: TENANT, boostUntil: extended, now: fiveDays }))?.text;
    expect(again).toBe('Your donor boost ends on 2026-12-28. Limits return to the base rate after that.');
  });

  it('says nothing about a boost that has already ended', async () => {
    const after = new Date(ENDS + DAY);

    expect(crossedBoostThresholds(ENDS, after)).toEqual([]);
    expect(await at(after)).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('is not silenced by the allowance family, and does not silence it', async () => {
    // One clock inside the boost's last week, with the pool parked just below half.
    const inside = new Date(ENDS - 6 * DAY);
    await repo().incrementUsage(TENANT, 5_499, inside);

    expect(await at(inside)).not.toBeNull();
    expect(await readAt(inside)).toMatch(
      /^You have used 50% of today's allowance \(5,500 of 10,000\)\. It resets at /u,
    );
    // Neither family repeats, and `kind` keeps their rows apart.
    expect(await at(inside)).toBeNull();
    expect(await readAt(inside)).toBeNull();
    const kinds = await db
      .prepare('SELECT DISTINCT kind FROM usage_notices WHERE tenant_id = ? ORDER BY kind')
      .bind(TENANT)
      .all<{ kind: string }>();
    expect(kinds.results.map((row) => row.kind)).toEqual(['boost', 'usage']);
  });
});

/**
 * The notice names the threshold and cycle it spoke (#138), so a caller that
 * mails a wall or a deadline keys the mail on the same identity the row carries.
 */
describe('which threshold spoke', () => {
  const ENDS = Date.parse('2026-12-26T12:00:00.000Z');
  const DAY = 86_400_000;

  it('names the highest fresh percentage and the allowance day', async () => {
    await repo().incrementUsage(TENANT, 9_199, DAY_ONE);

    const spoken = await spokenAt(DAY_ONE);

    expect(spoken).toMatchObject({ kind: 'usage', threshold: 90, cycleKey: usageDay(DAY_ONE) });
    expect(await rows()).toEqual([50, 75, 90]);
  });

  it('names the spent threshold when the pool is empty, even if lesser ones are fresh in the same call', async () => {
    await repo().incrementUsage(TENANT, 9_999, DAY_ONE);

    const spoken = await spokenAt(DAY_ONE);

    expect(spoken).toMatchObject({ kind: 'usage', threshold: USAGE_NOTICE_SPENT, cycleKey: usageDay(DAY_ONE) });
    expect(spoken?.text).toMatch(/^That used the last of today's allowance\./u);
  });

  it('moves the cycle with the allowance day', async () => {
    await repo().incrementUsage(TENANT, 9_999, DAY_ONE);
    await spokenAt(DAY_ONE);
    await repo().incrementUsage(TENANT, 9_999, DAY_TWO);

    expect(await spokenAt(DAY_TWO)).toMatchObject({ threshold: USAGE_NOTICE_SPENT, cycleKey: usageDay(DAY_TWO) });
  });

  it('names the smallest fresh boost window and the end instant as the cycle', async () => {
    const lastDay = BOOST_NOTICE_WINDOWS[2];
    const hoursLeft = new Date(ENDS - 2 * 3_600_000);

    const spoken = await boostNotice(db, { tenantId: TENANT, boostUntil: ENDS, now: hoursLeft });

    expect(spoken).toMatchObject({ kind: 'boost', threshold: lastDay, cycleKey: String(ENDS) });
    expect(lastDay).toBe(DAY);
  });

  it('names the week window when only the week has been reached, and the smaller one later', async () => {
    const week = await boostNotice(db, { tenantId: TENANT, boostUntil: ENDS, now: new Date(ENDS - 5 * DAY) });
    const last = await boostNotice(db, { tenantId: TENANT, boostUntil: ENDS, now: new Date(ENDS - 3_600_000) });

    expect(week?.threshold).toBe(BOOST_NOTICE_WINDOWS[0]);
    expect(last?.threshold).toBe(BOOST_NOTICE_WINDOWS[2]);
  });
});
