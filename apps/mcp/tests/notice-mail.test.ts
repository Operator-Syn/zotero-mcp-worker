import { MAILJET_SEND_URL, TenantsRepository, USAGE_NOTICE_SPENT, usageDay } from '@zmcp/core';
import { clearLibraryCache } from '@zmcp/mcp-core';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import { mailNotice, noticeMailKey } from '../src/notice-mail';
import { db, resetSchema, runTool, seed, stubWorld, tenantA, tenantEnv, toolOutcome } from './helpers/isolation';

/**
 * Issue #138: the two in-product notices that also go by email. The sentence in
 * the tool result is unconditional; the mail is the extra for a wall (the
 * allowance spent) or a deadline (the last day of a boost), once per threshold
 * per cycle. Mailjet is stubbed on the same `fetch` the Zotero stub installs, so
 * a test can count the sends exactly.
 */

const TENANT = tenantA();
const ADDRESS = 'person@example.com';
const DAY_ONE = new Date('2026-12-19T09:00:00.000Z');
const RESET_ONE = '2026-12-20T00:00:00.000Z';
const DAY = 86_400_000;
const SECRETS = { MAILJET_API_KEY: 'mj-public-key-0123456789', MAILJET_SECRET_KEY: 'mj-private-secret-abcdef' };
const SUCCESS =
  '{"Messages":[{"Status":"success","To":[{"Email":"person@example.com","MessageID":1,"MessageUUID":"u"}]}]}';
const ITEMS = [
  { key: 'ITEM1', version: 1, data: { key: 'ITEM1', itemType: 'journalArticle', title: 'T', creators: [] } },
];

let mailjet: Mock<(href: string, init?: RequestInit) => Response | Promise<Response>>;
let consoleError: ReturnType<typeof vi.spyOn>;

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** Route Mailjet to `answer` and everything else to whatever fetch stub is already installed. */
function stubMailjet(answer: () => Response | Promise<Response> = () => new Response(SUCCESS)): void {
  const upstream = globalThis.fetch;
  mailjet = vi.fn<(href: string, init?: RequestInit) => Response | Promise<Response>>(async () => answer());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return new URL(href).hostname === new URL(MAILJET_SEND_URL).hostname
        ? mailjet(href, init)
        : upstream(input, init);
    }),
  );
}

function env(): Env {
  return tenantEnv(SECRETS);
}

async function setAddress(email: string | null): Promise<void> {
  await db()
    .prepare('UPDATE accounts SET email = ?1 WHERE id = (SELECT account_id FROM tenants WHERE id = ?2)')
    .bind(email, TENANT.id)
    .run();
}

async function logRows(): Promise<{ template: string; idempotency_key: string; recipient: string; status: string }[]> {
  return (
    await db()
      .prepare('SELECT template, idempotency_key, recipient, status FROM email_log ORDER BY id')
      .all<{ template: string; idempotency_key: string; recipient: string; status: string }>()
  ).results;
}

async function noticeRows(): Promise<number[]> {
  const found = await db()
    .prepare('SELECT threshold FROM usage_notices WHERE tenant_id = ? ORDER BY threshold')
    .bind(TENANT.id)
    .all<{ threshold: number }>();
  return found.results.map((row) => row.threshold);
}

function sentBody(call = 0): { Subject: string; TextPart: string; HTMLPart: string; To: { Email: string }[] } {
  const init = mailjet.mock.calls[call]?.[1] as RequestInit;
  return (JSON.parse(String(init.body)) as { Messages: never[] }).Messages[0] as never;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(DAY_ONE);
  await resetSchema();
  await db().prepare('DROP TABLE IF EXISTS email_log').run();
  await db().batch(statements(migration0021).map((sql) => db().prepare(sql)));
  clearLibraryCache();
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  await seed(TENANT);
  await setAddress(ADDRESS);
  stubWorld([TENANT], { library: () => Response.json(ITEMS) });
  stubMailjet();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const spentNotice = {
  kind: 'usage' as const,
  threshold: USAGE_NOTICE_SPENT,
  cycleKey: usageDay(DAY_ONE),
  text: 'x',
};
const lastDayNotice = (until: number) => ({
  kind: 'boost' as const,
  threshold: DAY,
  cycleKey: String(until),
  text: 'x',
});

describe('which notices earn a mail', () => {
  it('mails the spent allowance once, as allowance-spent, keyed on the threshold and the day', async () => {
    const result = await mailNotice(env(), { tenantId: TENANT.id, notice: spentNotice, resetAt: RESET_ONE });

    expect(result).toMatchObject({ status: 'sent' });
    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(await logRows()).toEqual([
      {
        template: 'allowance-spent',
        idempotency_key: `notice:usage:${USAGE_NOTICE_SPENT}:${usageDay(DAY_ONE)}`,
        recipient: ADDRESS,
        status: 'sent',
      },
    ]);
    const message = sentBody();
    expect(message.To).toEqual([{ Email: ADDRESS }]);
    expect(message.Subject).toBe('Your Eisora allowance for today is used up');
    // The charge's ISO instant is spelled before it reaches the letter: the tool result prints
    // the machine form, the mail prints words, and both name the same moment.
    expect(message.TextPart).toContain('Until 20 December 2026 at 00:00 UTC');
  });

  it('mails the last day of a boost once, as boost-ending, with the UTC date', async () => {
    const until = Date.parse('2026-12-19T20:00:00.000Z');

    const result = await mailNotice(env(), { tenantId: TENANT.id, notice: lastDayNotice(until), resetAt: RESET_ONE });

    expect(result).toMatchObject({ status: 'sent' });
    expect(await logRows()).toEqual([
      {
        template: 'boost-ending',
        idempotency_key: `notice:boost:${DAY}:${until}`,
        recipient: ADDRESS,
        status: 'sent',
      },
    ]);
    expect(sentBody().Subject).toBe('Your Eisora donor boost is ending');
    expect(sentBody().TextPart).toContain('ends on 19 December 2026');
  });

  it('builds both keys from the constants, so a changed constant moves the key with it', () => {
    expect(noticeMailKey('usage', USAGE_NOTICE_SPENT, '2026-12-19')).toBe('notice:usage:100:2026-12-19');
    expect(noticeMailKey('boost', DAY, '1766174400000')).toBe('notice:boost:86400000:1766174400000');
  });

  it('does not mail 50, 75 or 90%, nor the week and three-day boost windows, and does not even look up an address', async () => {
    const lookups = vi.spyOn(db(), 'prepare');
    const quiet = [
      ...[50, 75, 90].map((threshold) => ({ ...spentNotice, threshold })),
      ...[7 * DAY, 3 * DAY].map((threshold) => ({ ...lastDayNotice(DAY_ONE.getTime() + 5 * DAY), threshold })),
    ];

    for (const notice of quiet) {
      expect(await mailNotice(env(), { tenantId: TENANT.id, notice, resetAt: RESET_ONE })).toBeNull();
    }

    expect(mailjet).not.toHaveBeenCalled();
    expect(lookups).not.toHaveBeenCalled();
    expect(await logRows()).toEqual([]);
  });

  it('sends the spent mail once when the same threshold speaks twice in a day: the second is a duplicate with no fetch', async () => {
    const first = await mailNotice(env(), { tenantId: TENANT.id, notice: spentNotice, resetAt: RESET_ONE });
    const second = await mailNotice(env(), { tenantId: TENANT.id, notice: spentNotice, resetAt: RESET_ONE });

    expect(first).toMatchObject({ status: 'sent' });
    expect(second).toEqual({ status: 'duplicate' });
    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(await logRows()).toHaveLength(1);
  });

  it('mails again for the next allowance day and for a boost with a new end instant', async () => {
    const tomorrow = { ...spentNotice, cycleKey: '2026-12-20' };
    await mailNotice(env(), { tenantId: TENANT.id, notice: spentNotice, resetAt: RESET_ONE });
    await mailNotice(env(), { tenantId: TENANT.id, notice: tomorrow, resetAt: '2026-12-21T00:00:00.000Z' });
    await mailNotice(env(), { tenantId: TENANT.id, notice: lastDayNotice(DAY_ONE.getTime() + 3_600_000), resetAt: '' });
    await mailNotice(env(), { tenantId: TENANT.id, notice: lastDayNotice(DAY_ONE.getTime() + 7_200_000), resetAt: '' });

    expect(mailjet).toHaveBeenCalledTimes(4);
  });
});

describe('what goes wrong stays out of the way', () => {
  it('sends nothing, and says nothing alarming, for an account with no address', async () => {
    await setAddress(null);

    const result = await mailNotice(env(), { tenantId: TENANT.id, notice: spentNotice, resetAt: RESET_ONE });

    expect(result).toBeNull();
    expect(mailjet).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(await logRows()).toEqual([]);
  });

  it('treats an address that is not an address as no address', async () => {
    await setAddress('not an address');

    expect(await mailNotice(env(), { tenantId: TENANT.id, notice: spentNotice, resetAt: RESET_ONE })).toBeNull();
    expect(mailjet).not.toHaveBeenCalled();
  });

  it('resolves, and does not throw, when Mailjet is down', async () => {
    stubMailjet(() => new Response('{}', { status: 503 }));

    const result = await mailNotice(env(), { tenantId: TENANT.id, notice: spentNotice, resetAt: RESET_ONE });

    expect(result).toMatchObject({ status: 'failed', reason: 'unavailable' });
  });

  it('resolves, and does not throw, when the lookup itself fails', async () => {
    vi.spyOn(db(), 'prepare').mockImplementation(() => {
      throw new Error('d1 is down');
    });

    expect(await mailNotice(env(), { tenantId: TENANT.id, notice: spentNotice, resetAt: RESET_ONE })).toBeNull();
    expect(mailjet).not.toHaveBeenCalled();
  });
});

describe('through the Worker', () => {
  function search(): Promise<Response> {
    return runTool('zotero_search', { query: 'anything' }, TENANT.token, env());
  }

  async function searched(): Promise<string> {
    const outcome = await toolOutcome(await search());
    expect(outcome.isError).toBe(false);
    return outcome.text;
  }

  function repo(): TenantsRepository {
    return new TenantsRepository(db());
  }

  it('writes two in-product notices and exactly one email when 90% is followed by the allowance spent', async () => {
    const baseline = await searched();
    await repo().incrementUsage(TENANT.id, 8_998, DAY_ONE);
    const ninety = await searched();
    expect(ninety).toContain('You have used 90% of today');
    expect(mailjet).not.toHaveBeenCalled();

    await repo().incrementUsage(TENANT.id, 999, DAY_ONE);
    const spent = await searched();

    expect(spent).toBe(`${baseline}\n\nThat used the last of today's allowance. Calls are refused until ${RESET_ONE}.`);
    expect(await noticeRows()).toEqual([50, 75, 90, USAGE_NOTICE_SPENT]);
    expect(mailjet).toHaveBeenCalledTimes(1);
    expect((await logRows()).map((row) => row.idempotency_key)).toEqual([
      `notice:usage:${USAGE_NOTICE_SPENT}:${usageDay(DAY_ONE)}`,
    ]);
  });

  it('sends one mail when the spent threshold is crossed a second time in the day', async () => {
    await repo().incrementUsage(TENANT.id, 9_999, DAY_ONE);
    expect(await searched()).toContain('That used the last of today');
    expect(mailjet).toHaveBeenCalledTimes(1);

    // The notice row is gone, as if the write that announced it had been lost,
    // so the same threshold speaks again; the mail's own claim still holds.
    await db().prepare('DELETE FROM usage_notices WHERE tenant_id = ?').bind(TENANT.id).run();
    await db().prepare('UPDATE usage_daily SET weight = 9999 WHERE tenant_id = ?').bind(TENANT.id).run();
    expect(await searched()).toContain('That used the last of today');

    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(await logRows()).toHaveLength(1);
  });

  it('gives a tenant with no address the in-product notice and no mail', async () => {
    await setAddress(null);
    await repo().incrementUsage(TENANT.id, 9_999, DAY_ONE);

    expect(await searched()).toContain('That used the last of today');

    expect(mailjet).not.toHaveBeenCalled();
    expect(await logRows()).toEqual([]);
    expect(await noticeRows()).toContain(USAGE_NOTICE_SPENT);
  });

  it('leaves the tool result unchanged when the send fails', async () => {
    const baseline = await searched();
    stubMailjet(() => new Response('{}', { status: 500 }));
    await repo().incrementUsage(TENANT.id, 9_998, DAY_ONE);

    const response = await search();
    const outcome = await toolOutcome(response);

    expect(response.status).toBe(200);
    expect(outcome.isError).toBe(false);
    expect(outcome.text).toBe(
      `${baseline}\n\nThat used the last of today's allowance. Calls are refused until ${RESET_ONE}.`,
    );
    expect(mailjet).toHaveBeenCalledTimes(1);
  });

  it('mails the last day of a boost and not the week before it', async () => {
    const ends = (until: number) =>
      db().prepare('UPDATE tenants SET boost_until = ? WHERE id = ?').bind(until, TENANT.id).run();

    await ends(DAY_ONE.getTime() + 5 * DAY);
    expect(await searched()).toContain('Your donor boost ends on 2026-12-24.');
    expect(mailjet).not.toHaveBeenCalled();

    const until = DAY_ONE.getTime() + 3_600_000;
    await ends(until);
    expect(await searched()).toContain('Your donor boost ends on 2026-12-19.');

    expect(mailjet).toHaveBeenCalledTimes(1);
    expect((await logRows()).map((row) => [row.template, row.idempotency_key])).toEqual([
      ['boost-ending', `notice:boost:${DAY}:${until}`],
    ]);
  });
});
