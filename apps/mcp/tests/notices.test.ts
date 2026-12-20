import { TenantsRepository } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLibraryCache } from '../src/zotero';
import {
  captureConsole,
  db,
  invoke,
  OPERATOR_TOKEN,
  resetSchema,
  runTool,
  seed,
  stubWorld,
  tenantA,
  tenantEnv,
  toolOutcome,
} from './helpers/isolation';

/**
 * Usage notices at the Worker (#115): the sentence rides the tool result that
 * succeeded, once, and nothing else. The clock is faked to the one instant the
 * allowance day is read from, so a day boundary is a `setSystemTime`.
 */

const TENANT = tenantA();
const DAY_ONE = new Date('2026-12-19T09:00:00.000Z');
const DAY_TWO = new Date('2026-12-20T09:00:00.000Z');
const RESET_ONE = '2026-12-20T00:00:00.000Z';
const ITEMS = [
  { key: 'ITEM1', version: 1, data: { key: 'ITEM1', itemType: 'journalArticle', title: 'T', creators: [] } },
];

function repo(): TenantsRepository {
  return new TenantsRepository(db());
}

async function noticeRows(): Promise<number[]> {
  const found = await db()
    .prepare('SELECT threshold FROM usage_notices WHERE tenant_id = ? ORDER BY threshold')
    .bind(TENANT.id)
    .all<{ threshold: number }>();
  return found.results.map((row) => row.threshold);
}

function search(): Promise<Response> {
  return runTool('zotero_search', { query: 'anything' }, TENANT.token);
}

/** The result text of one successful call, and the sentence appended to it if there is one. */
async function searched(): Promise<{ text: string; notice: string | null }> {
  const outcome = await toolOutcome(await search());
  expect(outcome.isError).toBe(false);
  const at = outcome.text.lastIndexOf('\n\n');
  const tail = at === -1 ? '' : outcome.text.slice(at + 2);
  const isNotice = tail.startsWith('You have used') || tail.startsWith('That used the last');
  return { text: outcome.text, notice: isNotice ? tail : null };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(DAY_ONE);
  await resetSchema();
  clearLibraryCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('usage notice on a successful tool call', () => {
  beforeEach(async () => {
    await seed(TENANT);
    stubWorld([TENANT], { library: () => Response.json(ITEMS) });
  });

  it('says nothing and writes nothing at 40%', async () => {
    await repo().incrementUsage(TENANT.id, 3_998, DAY_ONE);

    expect((await searched()).notice).toBeNull();
    expect(await noticeRows()).toEqual([]);
  });

  it('appends the 50% sentence once, as its own paragraph after the unchanged result', async () => {
    const baseline = (await searched()).text;
    await repo().incrementUsage(TENANT.id, 5_498, DAY_ONE);

    const { text, notice } = await searched();

    expect(notice).toBe(`You have used 50% of today's allowance (5,500 of 10,000). It resets at ${RESET_ONE}.`);
    expect(text).toBe(`${baseline}\n\n${notice}`);
    expect(await noticeRows()).toEqual([50]);
  });

  it('is silent on a second call the same day', async () => {
    await repo().incrementUsage(TENANT.id, 5_498, DAY_ONE);
    expect((await searched()).notice).not.toBeNull();

    expect((await searched()).notice).toBeNull();
    expect(await noticeRows()).toEqual([50]);
  });

  it('collapses a jump from 40% to 92% into the 90% sentence and three rows', async () => {
    await repo().incrementUsage(TENANT.id, 9_199, DAY_ONE);

    const { notice } = await searched();

    expect(notice).toContain('You have used 90%');
    expect(notice).toContain('(9,200 of 10,000)');
    expect(await noticeRows()).toEqual([50, 75, 90]);
  });

  it('speaks the spent sentence on the charge that empties the pool, and the next call is a bare 429', async () => {
    await repo().incrementUsage(TENANT.id, 9_999, DAY_ONE);

    const { notice } = await searched();
    expect(notice).toBe(`That used the last of today's allowance. Calls are refused until ${RESET_ONE}.`);

    const refused = await search();
    expect(refused.status).toBe(429);
    const body = await refused.text();
    expect(body).not.toContain('allowance (');
    expect(body).not.toContain('That used the last');
  });

  it('speaks the same thresholds again after the day rolls over', async () => {
    await repo().incrementUsage(TENANT.id, 5_498, DAY_ONE);
    expect((await searched()).notice).toContain('50%');

    vi.setSystemTime(DAY_TWO);
    await repo().incrementUsage(TENANT.id, 5_498, DAY_TWO);
    const { notice } = await searched();

    expect(notice).toContain('50%');
    expect(notice).toContain('2026-12-21T00:00:00.000Z');
  });

  it('does not re-announce a threshold when a boost moves the limit mid-day', async () => {
    await repo().incrementUsage(TENANT.id, 7_499, DAY_ONE);
    expect((await searched()).notice).toContain('75%');

    await repo().recordBoost(TENANT.id, DAY_ONE);
    await repo().incrementUsage(TENANT.id, 7_500, DAY_ONE);

    // 15,001 of the boosted 20,000 is past 50% and 75% again; both are already on record.
    expect((await searched()).notice).toBeNull();
    expect(await noticeRows()).toEqual([50, 75]);
  });

  it('does not spend the announcement on an error result: the next success still speaks', async () => {
    await repo().incrementUsage(TENANT.id, 5_499, DAY_ONE);
    stubWorld([TENANT], { library: () => new Response('boom', { status: 500 }) });

    // This failing call is the one that carries the pool to 5,500.
    const failed = await toolOutcome(await search());
    expect(failed.isError).toBe(true);
    expect(failed.text).not.toContain("today's allowance");
    expect(await noticeRows()).toEqual([]);

    stubWorld([TENANT], { library: () => Response.json(ITEMS) });
    expect((await searched()).notice).toContain('50%');
  });

  it('leaves non-tool methods alone', async () => {
    await repo().incrementUsage(TENANT.id, 5_498, DAY_ONE);
    const response = await invoke(
      new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TENANT.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
      tenantEnv(),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("today's allowance");
  });

  it('survives a notice write that throws: the result is successful and unchanged', async () => {
    const baseline = (await searched()).text;
    await repo().incrementUsage(TENANT.id, 5_497, DAY_ONE);
    await db().prepare('DROP TABLE usage_notices').run();
    const logged = captureConsole();

    try {
      const outcome = await toolOutcome(await search());

      expect(outcome).toEqual({ isError: false, text: baseline });
      expect(logged.lines.some((line) => line.startsWith('usage notice:'))).toBe(true);
    } finally {
      logged.restore();
    }
  });
});

describe('no sentence on anything but the success', () => {
  it('a daily-cap 429 carries none', async () => {
    await seed(TENANT);
    stubWorld([TENANT], { library: () => Response.json(ITEMS) });
    await repo().incrementUsage(TENANT.id, 10_000, DAY_ONE);

    const response = await search();

    expect(response.status).toBe(429);
    expect(await response.text()).not.toContain('allowance (');
    expect(await noticeRows()).toEqual([]);
  });

  it('a render refused with 3 units left carries none and records none', async () => {
    const writer = tenantA({ writesOptIn: true });
    await seed(writer);
    stubWorld([writer]);
    await repo().incrementUsage(writer.id, 9_997, DAY_ONE);

    const response = await runTool('zotero_pdf_pages', { attachmentKey: 'AAAA' }, writer.token);

    expect(response.status).toBe(429);
    expect(await response.text()).not.toContain('allowance (');
    expect(await noticeRows()).toEqual([]);
  });

  it('a 403 not_admitted carries none', async () => {
    await seed(TENANT, { admitted: false });
    stubWorld([TENANT], { library: () => Response.json(ITEMS) });
    await repo().incrementUsage(TENANT.id, 5_498, DAY_ONE);

    const response = await search();

    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('allowance (');
    expect(await noticeRows()).toEqual([]);
  });

  it('a 403 for a tenant with no key carries none', async () => {
    const keyless = tenantA({ credential: null });
    await seed(keyless);
    stubWorld([keyless]);
    await repo().incrementUsage(keyless.id, 5_498, DAY_ONE);

    const response = await runTool('zotero_search', {}, keyless.token);

    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('allowance (');
    expect(await noticeRows()).toEqual([]);
  });

  it('a 502 from an unreachable Zotero carries none and does not spend the announcement', async () => {
    await seed(TENANT);
    stubWorld([TENANT], { keysCurrent: () => new Response('down', { status: 500 }) });
    await repo().incrementUsage(TENANT.id, 5_498, DAY_ONE);

    const response = await search();

    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain('allowance (');
    expect(await noticeRows()).toEqual([]);
  });

  it('the operator token, with no tenant, never carries one', async () => {
    const operator = tenantEnv({
      TENANCY_MODE: 'off',
      ZOTERO_API_KEY: 'k',
      ZOTERO_LIBRARY_ID: '1',
      ZOTERO_LIBRARY_TYPE: 'user',
    });
    stubWorld([TENANT], { library: () => Response.json(ITEMS) });

    const outcome = await toolOutcome(await runTool('zotero_search', {}, OPERATOR_TOKEN, operator));

    expect(outcome.text).not.toContain("today's allowance");
  });
});
