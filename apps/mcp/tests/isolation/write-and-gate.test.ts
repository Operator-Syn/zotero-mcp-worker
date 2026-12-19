import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLibraryCache } from '../../src/zotero';
import {
  bodyOf,
  clearPdfObjects,
  type Fixture,
  invoke,
  libraryCalls,
  mutationCalls,
  OPERATOR_TOKEN,
  pdfBucket,
  post,
  refusalText,
  resetCalls,
  resetSchema,
  runTool,
  seed,
  stubWorld,
  tenantA,
  tenantB,
  tenantEnv,
  toolOutcome,
  toolRpc,
  upstreamCalls,
} from '../helpers/isolation';

/**
 * Plan section 2, rows 9-15 and 22-24: the write gates, the tenant gate, the
 * two R2 copy tools and the mode flag, all driven through the Worker's request
 * path with two tenants.
 *
 * Row 13's expected status is 401, not the plan's 403. The reviewed design
 * deliberately makes a suspended tenant byte-identical to an unknown token
 * (`principal.ts` module comment; gate review r1 mutation 2), so the plan's
 * 403 was superseded by that decision. The test asserts 401 and the absence of
 * any Zotero request.
 */

beforeEach(async () => {
  clearLibraryCache();
  await resetSchema();
  await clearPdfObjects();
  vi.useRealTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n% fixture\n%%EOF\n');

const WRITE_CALLS: [string, Record<string, unknown>][] = [
  ['zotero_create_item', { items: [{ itemType: 'book', title: 'Created' }] }],
  ['zotero_update_item', { items: [{ key: 'ITEM1', fields: { title: 'Updated' }, version: 1 }] }],
  ['zotero_trash_item', { keys: ['ITEM1'] }],
  ['zotero_restore_item', { keys: ['ITEM1'] }],
  ['zotero_delete_item', { keys: ['ITEM1'], confirm: 'ITEM1' }],
  ['zotero_create_collection', { name: 'New Collection' }],
  ['zotero_update_collection', { key: 'COLL1', name: 'Renamed' }],
  ['zotero_delete_collection', { key: 'COLL1', confirm: 'COLL1' }],
];

describe('write gates', () => {
  it('ROW 9 — a read-only key refuses all eight write tools before any non-GET', async () => {
    const a = tenantA({
      writesOptIn: true,
      access: {
        user: { library: true, files: true, write: false },
        groups: { '111': { library: true, write: false } },
      },
    });
    await seed(a);
    stubWorld([a]);

    for (const [name, args] of WRITE_CALLS) {
      resetCalls();
      const { isError, text } = await toolOutcome(await runTool(name, args, a.token));
      expect(isError, name).toBe(true);
      expect(text, name).toContain('no write access');
      expect(text, name).not.toContain(a.key);
      expect(mutationCalls(), name).toHaveLength(0);
      expect(libraryCalls(), name).toHaveLength(0);
    }
  });

  it('ROW 10 — a tenant that has not opted in is refused even though its key can write', async () => {
    const a = tenantA({
      writesOptIn: false,
      access: { user: { library: true, files: true, write: true } },
    });
    await seed(a);
    stubWorld([a]);

    const response = await runTool('zotero_create_item', { items: [{ itemType: 'book', title: 'T' }] }, a.token);

    expect(response.status).toBe(403);
    expect(await refusalText(response)).toContain('writes are not enabled');
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('ROW 11 — the write grant is per target: a group the key cannot write is refused while the own library succeeds', async () => {
    const a = tenantA({
      writesOptIn: true,
      access: {
        user: { library: true, files: true, write: true },
        groups: { '111': { library: true, write: false } },
      },
    });
    await seed(a);
    stubWorld([a], {
      library: (call) => {
        if (call.method === 'PATCH' && call.url.pathname === `/users/${a.zoteroUserId}/items/ITEM1`) {
          return new Response(null, { status: 204 });
        }
        if (call.method === 'GET' && call.url.pathname === `/users/${a.zoteroUserId}/items`) {
          return Response.json([
            { key: 'ITEM1', version: 2, data: { key: 'ITEM1', version: 2, itemType: 'book', title: 'Own edit' } },
          ]);
        }
        throw new Error(`unexpected library path ${call.method} ${call.url.pathname}`);
      },
    });

    const update = { items: [{ key: 'ITEM1', fields: { title: 'Own edit' }, version: 1 }] };
    const refused = await toolOutcome(await runTool('zotero_update_item', { ...update, library: '111' }, a.token));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('no write access to group 111');
    expect(libraryCalls()).toHaveLength(0);

    resetCalls();
    const allowed = await toolOutcome(await runTool('zotero_update_item', update, a.token));
    expect(allowed.isError).toBe(false);
    expect(allowed.text).toContain('Updated: 1 succeeded');
    expect(mutationCalls().map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      `PATCH /users/${a.zoteroUserId}/items/ITEM1`,
    ]);
  });

  it('ROW 12 — a wrong confirm on permanent delete is refused with zero DELETE requests', async () => {
    const a = tenantA({
      writesOptIn: true,
      access: { user: { library: true, files: true, write: true } },
    });
    await seed(a);
    stubWorld([a]);

    const { isError, text } = await toolOutcome(
      await runTool('zotero_delete_item', { keys: ['ITEM1'], confirm: 'ITEM2' }, a.token),
    );

    expect(isError).toBe(true);
    expect(text).toContain('permanent');
    expect(text).toContain('NOT performed');
    expect(mutationCalls()).toHaveLength(0);
    expect(libraryCalls()).toHaveLength(0);
  });
});

describe('tenant gate', () => {
  it('ROW 13 — a suspended tenant is refused before decryption or any Zotero request', async () => {
    // `bogus` would decrypt-fail with a 403; a 401 proves the status check ran
    // before the credential row was opened.
    const suspended = tenantA({ status: 'suspended', credential: 'bogus' });
    await seed(suspended);
    stubWorld([suspended]);

    const response = await runTool('zotero_search', {}, suspended.token);

    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('Bearer');
    expect(await refusalText(response)).not.toContain('suspended');
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('ROW 14 — a missing or revoked key row never falls back to the deployment key', async () => {
    const missing = tenantA({ credential: null });
    const revoked = tenantB({ revoked: true });
    await seed(missing);
    await seed(revoked);
    stubWorld([missing, revoked]);

    const env = tenantEnv({
      ZOTERO_API_KEY: 'operator-deployment-key',
      ZOTERO_LIBRARY_TYPE: 'group',
      ZOTERO_LIBRARY_ID: revoked.groups[0]?.id ?? '222',
    });
    for (const fixture of [missing, revoked]) {
      const response = await runTool('zotero_search', {}, fixture.token, env);
      expect(response.status).toBe(403);
      expect(await refusalText(response)).toBe('No Zotero key is linked to this account.');
    }
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('ROW 15 — no bearer, an unknown bearer and the deployment token all get one 401 with no tenant', async () => {
    const a = tenantA();
    await seed(a);
    stubWorld([a]);

    const responses: Response[] = [];
    for (const token of [null, 'unknown-token', OPERATOR_TOKEN]) {
      responses.push(await invoke(post(toolRpc(1, 'zotero_search', {}), token)));
    }

    for (const response of responses) {
      expect(response.status).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toBe('Bearer realm="zotero-mcp"');
    }
    const bodies = await Promise.all(responses.map((response) => response.text()));
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).not.toContain(a.id);
    expect(upstreamCalls()).toHaveLength(0);
  });
});

describe('R2 copies and observability', () => {
  it('ROW 22 — two tenants sharing one group download to different tenant prefixes and disclose neither', async () => {
    const a: Fixture = tenantA({
      writesOptIn: true,
      access: {
        user: { library: true, files: true, write: false },
        groups: { '222': { library: true, write: false } },
      },
      groups: [{ id: '222', name: 'Shared Lab' }],
    });
    const b: Fixture = tenantB({
      writesOptIn: true,
      access: {
        user: { library: true, files: true, write: false },
        groups: { '222': { library: true, write: false } },
      },
      groups: [{ id: '222', name: 'Shared Lab' }],
    });
    await seed(a);
    await seed(b);
    stubWorld([a, b], {
      library: (call) => {
        if (call.url.pathname === '/groups/222/items/ATT') {
          return Response.json({
            key: 'ATT',
            version: 1,
            data: {
              key: 'ATT',
              itemType: 'attachment',
              filename: 'shared.pdf',
              contentType: 'application/pdf',
              linkMode: 'imported_file',
            },
          });
        }
        if (call.url.pathname === '/groups/222/items/ATT/file') {
          return new Response(PDF_BYTES, { headers: { 'content-type': 'application/pdf' } });
        }
        throw new Error(`unexpected library path ${call.method} ${call.url.pathname}`);
      },
    });

    const first = await toolOutcome(
      await runTool('zotero_download_pdf', { attachmentKey: 'ATT', library: '222' }, a.token),
    );
    const second = await toolOutcome(
      await runTool('zotero_download_pdf', { attachmentKey: 'ATT', library: '222' }, b.token),
    );

    const keyA = `tenants/${a.id}/pdfs/group-222/ATT/shared.pdf`;
    const keyB = `tenants/${b.id}/pdfs/group-222/ATT/shared.pdf`;
    expect(first.isError).toBe(false);
    expect(first.text).toContain(`Object key: ${keyA}`);
    expect(first.text).not.toContain(b.id);
    expect(second.isError).toBe(false);
    expect(second.text).toContain(`Object key: ${keyB}`);
    expect(second.text).not.toContain(a.id);

    expect(await pdfBucket().head(keyA)).not.toBeNull();
    expect(await pdfBucket().head(keyB)).not.toBeNull();
    expect(mutationCalls()).toHaveLength(0);
  });

  it('ROW 23 — /health in tenant mode carries no library and no tenant data, token or not', async () => {
    const a = tenantA();
    await seed(a);
    stubWorld([a]);

    const anonymous = await invoke(new Request('https://example.com/health'));
    const tenant = await invoke(
      new Request('https://example.com/health', { headers: { Authorization: `Bearer ${a.token}` } }),
    );
    const operator = await invoke(
      new Request('https://example.com/health', { headers: { Authorization: `Bearer ${OPERATOR_TOKEN}` } }),
    );

    for (const response of [anonymous, tenant, operator]) {
      expect(response.status).toBe(200);
      const payload = (await bodyOf(response)) as unknown as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(['ok', 'service', 'tools']);
      expect(payload).not.toHaveProperty('library');
      expect(JSON.stringify(payload)).not.toContain(a.id);
      expect(JSON.stringify(payload)).not.toContain(a.token);
    }
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('ROW 24 — unset and off are the deployment path, on is tenants, and a typo is a 500', async () => {
    const a = tenantA();
    await seed(a);
    stubWorld([a]);
    const unsetWithToken = await invoke(
      post(toolRpc(1, 'tools/list', {}), OPERATOR_TOKEN),
      tenantEnv({ TENANCY_MODE: undefined }),
    );
    const offWithToken = await invoke(
      post(toolRpc(1, 'tools/list', {}), OPERATOR_TOKEN),
      tenantEnv({ TENANCY_MODE: 'off' }),
    );
    const unsetWithout = await invoke(post(toolRpc(1, 'tools/list', {}), null), tenantEnv({ TENANCY_MODE: undefined }));

    expect(unsetWithToken.status).toBe(200);
    expect(offWithToken.status).toBe(200);
    expect(await unsetWithToken.text()).toBe(await offWithToken.text());
    expect(unsetWithout.status).toBe(401);

    const onWithTenant = await invoke(post(toolRpc(1, 'tools/list', {}), a.token));
    const onWithOperator = await invoke(post(toolRpc(1, 'tools/list', {}), OPERATOR_TOKEN));
    expect(onWithTenant.status).toBe(200);
    expect(onWithOperator.status).toBe(401);

    const garbage = await invoke(post(toolRpc(1, 'tools/list', {}), a.token), tenantEnv({ TENANCY_MODE: 'sometimes' }));
    expect(garbage.status).toBe(500);
    expect(await refusalText(garbage)).toContain('TENANCY_MODE');
  });
});
