import { env, reset, runInDurableObject } from 'cloudflare:test';
import { clearLibraryCache } from '@zmcp/mcp-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireRender } from '../src/rendergate';
import {
  acquireHostSlot,
  type HostSlotOutcome,
  RENDER_QUEUE_NAME,
  RENDER_QUEUE_STATE_KEY,
  type RenderQueueState,
  releaseHostSlot,
} from '../src/renderqueue';
import { type Fixture, invoke, post, resetSchema, runTool, seed, tenantA, tenantB, toolRpc } from './helpers/isolation';

/**
 * M5 evidence: two tenants rendering at once, measured through the dispatch path.
 *
 * The claim recorded here is about **this Worker's scheduling**, not about poppler: a render
 * takes 120 ms instead of up to 90 s, and the renderer is a stub. What the numbers show is
 * the thing the milestone asks for — that two tenants sharing one render host inside the
 * 15-second budget neither starve each other nor have their pages mixed up — and the
 * mechanism is the real one, because both tenants arrive through `worker.fetch`: the
 * per-tenant slot in `rendergate.ts`, the global `RENDER_QUEUE`, and the dispatch boundary
 * that releases both.
 *
 * Three facts this measurement had to learn from the code, and each one changes how it asks:
 *
 *   - **A repeated page request does not render.** A page already stored at the requested dpi
 *     is served from R2, so four identical requests would exercise the cache once and render
 *     once. Each request here asks for a page nobody has asked for yet.
 *   - **Two waiters per tenant is the queue's fairness rule.** A third concurrent render from
 *     one tenant is refused `render_queue_full` by design, so the measurement runs two per
 *     tenant — the widest the queue admits — and requires no refusal at that width.
 *   - **The shared test helper cannot see a multipart body** (`stubUpstream` records only
 *     string bodies), so this file stubs `fetch` itself, which is also what lets it read the
 *     pages the Worker actually asked the renderer for. The helper's Zotero fixtures are not
 *     used; the two attachments here are answered directly.
 */

const RENDER_MS = 120;
const pdfFor = (tenant: string) => new TextEncoder().encode(`%PDF-1.7\n% measurement fixture for ${tenant}\n%%EOF\n`);

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

const ATTACHMENTS: Record<string, string> = { 'tenant-a': 'ATTAAAA1', 'tenant-b': 'ATTBBBB2' };

interface Observation {
  readonly tenant: string;
  readonly attachment: string;
  readonly pages: string;
  readonly status: number;
  readonly failure: string | null;
  /** Milliseconds from the start of the measurement. */
  readonly startedAt: number;
  readonly endedAt: number;
  readonly keys: string[];
}

interface RenderLog {
  inFlight: number;
  maxInFlight: number;
  served: { tenant: string; pages: string; startedAt: number; endedAt: number }[];
}

interface Upstream {
  method: string;
  url: URL;
  body: unknown;
}

const attachmentOf = (fixture: Fixture): string => ATTACHMENTS[fixture.id] ?? 'ATTUNKNOWN';

/**
 * Serves Zotero (one attachment record and one file per tenant) and the renderer, and counts
 * how many renders hold the host at once. The render's own input names the tenant, so
 * attribution comes from the document bytes rather than from bookkeeping on trust.
 */
function stubUpstreams(startedAt: number): RenderLog {
  const log: RenderLog = { inFlight: 0, maxInFlight: 0, served: [] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const call: Upstream = { method: init?.method ?? 'GET', url, body: init?.body };

      if (url.hostname === 'pdf-render.example') {
        const form = call.body instanceof FormData ? call.body : null;
        const asked = String(form?.get('pages') ?? '');
        const file = form?.get('file');
        const text = file === null || file === undefined || typeof file === 'string' ? '' : await file.text();
        const tenant = /fixture for (tenant-[ab])/.exec(text)?.[1] ?? 'unknown';
        const pages = asked
          .split(',')
          .map((page) => Number(page))
          .filter((page) => Number.isInteger(page) && page > 0);

        log.inFlight += 1;
        log.maxInFlight = Math.max(log.maxInFlight, log.inFlight);
        // This render holds the host now. If another enters before this one leaves, the host
        // was leased twice — the interleaving the queue exists to prevent.
        const began = Date.now() - startedAt;
        await new Promise<void>((resolve) => setTimeout(resolve, RENDER_MS));
        log.served.push({ tenant, pages: asked, startedAt: began, endedAt: Date.now() - startedAt });
        log.inFlight -= 1;

        return Response.json({
          pageCount: 16,
          rendered: pages.map((page) => ({ page, width: 1020, height: 1320, pngBase64: PNG_BASE64 })),
        });
      }

      // The gate validates the key at /keys/current before it lets a request through.
      if (url.pathname === '/keys/current') {
        const key = new Headers(init?.headers).get('Zotero-API-Key') ?? '';
        const fixture = key === tenantB().key ? tenantB() : tenantA();
        return Response.json({
          userID: Number(fixture.zoteroUserId),
          username: fixture.username,
          access: fixture.access,
        });
      }

      // Zotero: the file bytes, or the attachment record that names them.
      if (url.pathname.endsWith('/file')) {
        const owner = url.pathname.includes(`/${tenantB().zoteroUserId}/`) ? 'tenant-b' : 'tenant-a';
        return new Response(pdfFor(owner), { headers: { 'content-type': 'application/pdf' } });
      }
      const groups = /^\/users\/(\d+)\/groups$/.exec(url.pathname);
      if (groups !== null) {
        const fixture = groups[1] === tenantB().zoteroUserId ? tenantB() : tenantA();
        return Response.json(fixture.groups.map((group) => ({ id: Number(group.id), data: { name: group.name } })));
      }
      const key = url.pathname.split('/').pop() ?? '';
      return Response.json({
        key,
        version: 1,
        data: {
          key,
          itemType: 'attachment',
          filename: `${key}.pdf`,
          contentType: 'application/pdf',
          linkMode: 'imported_file',
        },
      });
    }),
  );
  return log;
}

async function bodyOf(response: Response): Promise<{ text: string; keys: string[] }> {
  const body = (await response.json()) as { result?: { content?: { type: string; text?: string }[] } };
  const text = body.result?.content?.find((block) => block.type === 'text')?.text ?? '';
  // The same key is named more than once in the result (the page line and the link), so the
  // set is what counts: one page, one object.
  const keys = [...new Set([...text.matchAll(/ATT[AB]{2,}\d[^\s—]*/g)].map((match) => match[0]))];
  return { text, keys };
}

async function renderFor(fixture: Fixture, pages: string, startedAt: number): Promise<Observation> {
  const attachment = attachmentOf(fixture);
  const began = Date.now() - startedAt;
  const response = await runTool('zotero_pdf_pages', { attachmentKey: attachment, pages }, fixture.token);
  const ended = Date.now() - startedAt;
  const { text, keys } = await bodyOf(response.clone());
  return {
    tenant: fixture.id,
    attachment,
    pages,
    status: response.status,
    failure: text.includes('failed') ? text.slice(0, 140) : null,
    startedAt: began,
    endedAt: ended,
    keys,
  };
}

const bucket = () => (env as unknown as Env).PDF_BUCKET;

beforeEach(async () => {
  clearLibraryCache();
  // `reset()` returns the runtime to its initial storage, so it comes first: a schema built
  // before it would be wiped and every seed would fail on a missing table.
  await reset();
  await resetSchema();
  for (const prefix of ['pdfs/', 'tenants/']) {
    const existing = await bucket().list({ prefix });
    for (const object of existing.objects) await bucket().delete(object.key);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('two tenants rendering at once', () => {
  it('completes both, leases the host to one render at a time, and keeps each tenant’s pages its own', async () => {
    const startedAt = Date.now();
    const log = stubUpstreams(startedAt);
    await seed(tenantA());
    await seed(tenantB());

    // Two tenants, two renders each — the queue's own per-tenant width — all in flight
    // together. Distinct pages, because a page already stored is served from R2.
    const results = await Promise.all([
      renderFor(tenantA(), '1', startedAt),
      renderFor(tenantA(), '3', startedAt),
      renderFor(tenantB(), '5', startedAt),
      renderFor(tenantB(), '7', startedAt),
    ]);

    console.log(
      [
        'tenant    attachment pages status  start →     end   keys  failure',
        ...results.map(
          (row) =>
            `${row.tenant.padEnd(9)} ${row.attachment} ${row.pages.padEnd(5)} ${String(row.status).padEnd(6)} ${String(row.startedAt).padStart(5)}ms → ${String(row.endedAt).padStart(4)}ms   ${row.keys.length}   ${row.failure ?? ''}`,
        ),
        '',
        `renders served: ${log.served.length}, max renders in flight at once: ${log.maxInFlight}`,
        ...log.served.map(
          (call) =>
            `  ${call.tenant.padEnd(9)} pages ${call.pages.padEnd(2)} held the host ${String(call.startedAt).padStart(5)}ms → ${String(call.endedAt).padStart(4)}ms`,
        ),
      ].join('\n'),
    );

    // Neither tenant starved: every request came back with its page.
    expect(results.map((row) => row.status)).toEqual([200, 200, 200, 200]);
    expect(results.every((row) => row.keys.length >= 1)).toBe(true);

    // Four distinct pages were rendered — nothing came from the cache, so the four numbers
    // above are four renders and not one render read four times.
    expect(log.served).toHaveLength(4);
    expect(new Set(log.served.map((call) => call.pages)).size).toBe(4);

    // One render at a time on the host: two tenants' pages cannot be produced concurrently.
    expect(log.maxInFlight).toBe(1);

    // Each tenant's page came back under its own attachment: a key carrying the other
    // tenant's attachment is exactly the interleaving this test exists to refuse.
    for (const row of results) {
      for (const key of row.keys) expect(key).toContain(row.attachment);
    }

    // Both tenants were served, in the order they arrived: FIFO gives the earlier work the
    // host first, so tenant-b's renders follow tenant-a's. What "neither starves" means
    // here is that nobody was refused and both finished well inside the 15-second budget —
    // the last request waited ~600 ms, not the whole budget.
    const lastEnded = Math.max(...results.map((row) => row.endedAt));
    expect(lastEnded).toBeLessThan(5_000);
    // Serialized, not parallel: four renders of 120 ms cannot finish faster than one at a time.
    expect(lastEnded).toBeGreaterThanOrEqual(4 * RENDER_MS - 40);
  });
});

const SLOW_ENTRY_MS = 75_000;

describe('a batched render keeps its leases', () => {
  it('renews before the second slow entry, so the host and a full gate stay held past the TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2099-01-01T00:00:00.000Z'));
    const runtime = env as unknown as Env;
    await seed(tenantA());
    await seed(tenantB());

    // Three of tenant-a's four admission slots are already in use. The batch
    // takes the fourth; on the unfixed tree its lease ages out at 120 s and a
    // fourth extra acquire succeeds by the second entry.
    for (let index = 0; index < 3; index += 1) {
      expect(await acquireRender(runtime, 'tenant-a')).not.toBeNull();
    }

    const observed: {
      renderCalls: number;
      admittedLate: boolean[];
      steal: Promise<HostSlotOutcome> | null;
      stealSettledEarly: boolean;
      queueStateAtSecondEntry: RenderQueueState | null;
    } = { renderCalls: 0, admittedLate: [], steal: null, stealSettledEarly: false, queueStateAtSecondEntry: null };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const key = new Headers(init?.headers).get('Zotero-API-Key') ?? '';
        const fixture = key === tenantB().key ? tenantB() : tenantA();

        if (url.hostname === 'pdf-render.example') {
          const form = init?.body instanceof FormData ? init.body : null;
          const asked = String(form?.get('pages') ?? '');
          const pages = asked
            .split(',')
            .map((page) => Number(page))
            .filter((page) => Number.isInteger(page) && page > 0);
          observed.renderCalls += 1;
          // Two slow entries: 150 s in total, past the 120 s lease TTL.
          vi.setSystemTime(new Date(Date.now() + SLOW_ENTRY_MS));

          if (observed.renderCalls === 2) {
            // At +150 s the fixed tree has a renewed lease (75 s old). Four
            // gate acquires must stop at the fourth slot held by the batch;
            // the unfixed tree admits all four after the original lease aged out.
            const attempts: boolean[] = [];
            for (let index = 0; index < 4; index += 1) {
              attempts.push((await acquireRender(runtime, 'tenant-a')) !== null);
            }
            observed.admittedLate = attempts;

            // Another tenant asks for the single host while entry two is still
            // running: it must queue, not be granted the host.
            const steal = acquireHostSlot(runtime, 'tenant-b');
            observed.steal = steal;
            const early: { outcome: HostSlotOutcome | null } = { outcome: null };
            steal.then((outcome) => {
              early.outcome = outcome;
            });
            steal.catch(() => {});
            await new Promise<void>((resolve) => setTimeout(resolve, 25));
            observed.stealSettledEarly = early.outcome !== null;
            observed.queueStateAtSecondEntry = await runInDurableObject(
              runtime.RENDER_QUEUE.get(runtime.RENDER_QUEUE.idFromName(RENDER_QUEUE_NAME)),
              async (_instance, state) =>
                (await state.storage.get<RenderQueueState>(RENDER_QUEUE_STATE_KEY)) ?? { holders: {}, waiters: [] },
            );
          }

          return Response.json({
            pageCount: 2,
            rendered: pages.map((page) => ({ page, width: 1020, height: 1320, pngBase64: PNG_BASE64 })),
          });
        }

        if (url.pathname === '/keys/current') {
          return Response.json({
            userID: Number(fixture.zoteroUserId),
            username: fixture.username,
            access: fixture.access,
          });
        }
        const groups = /^\/users\/(\d+)\/groups$/.exec(url.pathname);
        if (groups !== null) {
          return Response.json(fixture.groups.map((group) => ({ id: Number(group.id), data: { name: group.name } })));
        }
        if (url.pathname.endsWith('/file')) {
          return new Response(pdfFor(fixture.id), { headers: { 'content-type': 'application/pdf' } });
        }
        const attachment = url.pathname.split('/').pop() ?? '';
        return Response.json({
          key: attachment,
          version: 1,
          data: {
            key: attachment,
            itemType: 'attachment',
            filename: `${attachment}.pdf`,
            contentType: 'application/pdf',
            linkMode: 'imported_file',
          },
        });
      }),
    );

    const attachment = ATTACHMENTS['tenant-a'] ?? 'ATTAAAA1';
    const request = post(
      [
        toolRpc(1, 'zotero_pdf_pages', { attachmentKey: attachment, pages: '1' }),
        toolRpc(2, 'zotero_pdf_pages', { attachmentKey: attachment, pages: '2' }),
      ],
      tenantA().token,
    );
    const response = await invoke(request);

    let stealOutcome: HostSlotOutcome | null = null;
    if (observed.steal !== null) {
      stealOutcome = await observed.steal;
      if (stealOutcome.ok) await releaseHostSlot(runtime, stealOutcome.lease);
    }

    const payload = (await response.json()) as Array<{
      result?: { isError?: boolean; content?: { type: string; text?: string }[] };
    }>;
    expect(response.status).toBe(200);
    expect(observed.renderCalls).toBe(2);
    expect(payload).toHaveLength(2);
    expect(payload.every((answer) => answer.result?.isError !== true)).toBe(true);

    // The batch's own lease was renewed, so only three more admission slots
    // existed by the second entry; the fourth acquire was refused.
    expect(observed.admittedLate).toEqual([true, true, true, false]);

    // The host stayed with the batch: another tenant queued and was served only
    // after the batch released it.
    expect(observed.stealSettledEarly).toBe(false);
    expect(stealOutcome?.ok).toBe(true);
    expect(Object.keys(observed.queueStateAtSecondEntry?.holders ?? {})).toHaveLength(1);
    expect(observed.queueStateAtSecondEntry?.waiters).toHaveLength(1);
  });

  it('fails closed: renewal returning false before a later entry leaves that entry undispatched', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2099-01-01T00:00:00.000Z'));
    await seed(tenantA());

    let renderCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const key = new Headers(init?.headers).get('Zotero-API-Key') ?? '';
        const fixture = key === tenantB().key ? tenantB() : tenantA();

        if (url.hostname === 'pdf-render.example') {
          const form = init?.body instanceof FormData ? init.body : null;
          const asked = String(form?.get('pages') ?? '');
          const pages = asked
            .split(',')
            .map((page) => Number(page))
            .filter((page) => Number.isInteger(page) && page > 0);
          renderCalls += 1;
          // The first entry overruns the TTL. The renewal before entry two
          // therefore finds the lease already reclaimed and returns false.
          vi.setSystemTime(new Date(Date.now() + 130_000));
          return Response.json({
            pageCount: 2,
            rendered: pages.map((page) => ({ page, width: 1020, height: 1320, pngBase64: PNG_BASE64 })),
          });
        }

        if (url.pathname === '/keys/current') {
          return Response.json({
            userID: Number(fixture.zoteroUserId),
            username: fixture.username,
            access: fixture.access,
          });
        }
        const groups = /^\/users\/(\d+)\/groups$/.exec(url.pathname);
        if (groups !== null) {
          return Response.json(fixture.groups.map((group) => ({ id: Number(group.id), data: { name: group.name } })));
        }
        if (url.pathname.endsWith('/file')) {
          return new Response(pdfFor(fixture.id), { headers: { 'content-type': 'application/pdf' } });
        }
        const attachment = url.pathname.split('/').pop() ?? '';
        return Response.json({
          key: attachment,
          version: 1,
          data: {
            key: attachment,
            itemType: 'attachment',
            filename: `${attachment}.pdf`,
            contentType: 'application/pdf',
            linkMode: 'imported_file',
          },
        });
      }),
    );

    const attachment = ATTACHMENTS['tenant-a'] ?? 'ATTAAAA1';
    const response = await invoke(
      post(
        [
          toolRpc(1, 'zotero_pdf_pages', { attachmentKey: attachment, pages: '1' }),
          toolRpc(2, 'zotero_pdf_pages', { attachmentKey: attachment, pages: '2' }),
        ],
        tenantA().token,
      ),
    );
    const payload = (await response.json()) as Array<{
      id?: number;
      result?: { isError?: boolean };
      error?: { code: number; message: string; data?: { code?: string; retryAfter?: number } };
    }>;

    // Entry one ran; entry two was refused before dispatch, so the renderer
    // never saw its page even though its JSON-RPC id is answered.
    expect(renderCalls).toBe(1);
    expect(response.status).toBe(503);
    expect(payload).toHaveLength(2);
    expect(payload[0]?.result?.isError).not.toBe(true);
    expect(payload[1]?.error).toMatchObject({
      code: -32000,
      data: { code: 'render_concurrency', retryAfter: 1 },
    });
    expect(payload[1]?.error?.message).toMatch(/lease/i);
  });
});
