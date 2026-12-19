import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcpPost } from '../../src/mcp';
import { clearLibraryCache, type ZoteroAccess } from '../../src/zotero';
import {
  clearPdfObjects,
  type Fixture,
  invoke,
  libraryCalls,
  mutationCalls,
  pdfBucket,
  post,
  refusalText,
  resetCalls,
  resetSchema,
  rpc,
  runTool,
  seed,
  stubWorld,
  tenantA,
  tenantB,
  tenantEnv,
  toolOutcome,
  toolRpc,
  upstreamCalls,
  zoteroCalls,
} from '../helpers/isolation';

/**
 * The cases the plan rows do not spell out:
 *
 * - a batch is inspected as a whole, and a non-`tools/call` method cannot reach
 *   a tool;
 * - the gate and the dispatcher parse the same body independently, so a raw
 *   body must not be constructible that one accepts and the other reads as a
 *   permitted write;
 * - a tenant whose own library is unreachable (STATE F5);
 * - a read-only key still downloads a PDF, under its own tenant prefix;
 * - the opt-in and grant refusals are different sentences (review L2), and an
 *   access that omits `writesOptIn` fails closed at the tool layer (review M1).
 *
 * These are a weaker guarantee than red-first: the handler existed before this
 * suite, so each guarantee is proved by removing its guard afterwards and
 * recording the test that died. See the slice file's mutation table.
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

const emptyItems = () => Response.json([], { headers: { 'Total-Results': '0' } });
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n% fixture\n%%EOF\n');

describe('batched requests', () => {
  it('BATCH 1 — a write in a batch refuses the whole batch on a read_only tenant, with no request at all', async () => {
    const a = tenantA({
      status: 'read_only',
      writesOptIn: true,
      access: { user: { library: true, files: true, write: true } },
    });
    await seed(a);
    stubWorld([a]);

    const response = await invoke(
      post(
        [toolRpc(1, 'zotero_search', {}), toolRpc(2, 'zotero_create_item', { items: [{ itemType: 'book' }] })],
        a.token,
      ),
    );

    expect(response.status).toBe(403);
    expect(await refusalText(response)).toContain('read-only');
    expect(upstreamCalls()).toHaveLength(0);

    // A notification-shaped write (no id) in the same batch is still a write
    // the gate must see; the whole batch stays refused.
    const hidden = await invoke(
      post(
        [
          toolRpc(1, 'zotero_search', {}),
          {
            jsonrpc: '2.0',
            method: 'tools/call',
            params: { name: 'zotero_create_item', arguments: { items: [{ itemType: 'book' }] } },
          },
        ],
        a.token,
      ),
    );
    expect(hidden.status).toBe(403);
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('BATCH 2 — a cross-tenant read in a batch is denied while the legitimate entry is served', async () => {
    const a = tenantA();
    const b = tenantB();
    await seed(a);
    await seed(b);
    stubWorld([a, b], {
      library: (call) => {
        if (call.url.pathname === `/users/${a.zoteroUserId}/items/top`) return emptyItems();
        throw new Error(`unexpected library path ${call.url.pathname}`);
      },
    });

    const response = await invoke(
      post(
        [toolRpc(1, 'zotero_search', {}), toolRpc(2, 'zotero_search', { library: b.groups[0]?.id ?? '222' })],
        a.token,
      ),
    );
    const payload = (await response.json()) as { result?: { isError?: boolean; content?: { text?: string }[] } }[];

    expect(response.status).toBe(200);
    expect(payload).toHaveLength(2);
    expect(payload[0]?.result?.isError).toBe(false);
    expect(payload[0]?.result?.content?.[0]?.text).toContain('No items matched');
    expect(payload[1]?.result?.isError).toBe(true);
    expect(payload[1]?.result?.content?.[0]?.text).toContain('Library not available to this account.');
    expect(libraryCalls().map((call) => call.url.pathname)).toEqual([`/users/${a.zoteroUserId}/items/top`]);
  });

  it('BATCH 3 — a non-tools/call method cannot reach a tool, whatever it names in params', async () => {
    const a = tenantA({ writesOptIn: false });
    await seed(a);
    stubWorld([a]);

    const response = await invoke(
      post(
        [
          rpc(1, 'initialize', { name: 'zotero_create_item' }),
          rpc(2, 'tools/list', { name: 'zotero_create_item' }),
          rpc(3, 'not/a/tool/call', { name: 'zotero_create_item', arguments: { items: [{ itemType: 'book' }] } }),
        ],
        a.token,
      ),
    );

    expect(response.status).toBe(200);
    expect(mutationCalls()).toHaveLength(0);
    expect(libraryCalls()).toHaveLength(0);
  });
});

describe('two parsers, one body', () => {
  async function readOnlyTenant(): Promise<Fixture> {
    const a = tenantA({
      status: 'read_only',
      writesOptIn: true,
      access: { user: { library: true, files: true, write: true } },
    });
    await seed(a);
    stubWorld([a]);
    return a;
  }

  it('PARSE 1 — duplicate params.name resolves to the last value in both parsers, so the write is refused', async () => {
    const a = await readOnlyTenant();
    const body =
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"zotero_search","arguments":{},' +
      '"name":"zotero_create_item"}}';

    const response = await invoke(post(body, a.token));

    expect(response.status).toBe(403);
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('PARSE 2 — duplicate method resolves to the last value in both parsers, so the write is refused', async () => {
    const a = await readOnlyTenant();
    const body =
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{},"method":"tools/call",' +
      '"params":{"name":"zotero_create_item","arguments":{"items":[{"itemType":"book"}]}}}';

    const response = await invoke(post(body, a.token));

    expect(response.status).toBe(403);
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('PARSE 3 — trailing bytes are a 400 in both parsers, before any metadata fetch', async () => {
    const a = await readOnlyTenant();

    const response = await invoke(post('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}} trailing', a.token));

    expect(response.status).toBe(400);
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('PARSE 4 — a wrong Content-Type changes neither parser, so the write is still refused', async () => {
    const a = await readOnlyTenant();
    const body = JSON.stringify(toolRpc(1, 'zotero_create_item', { items: [{ itemType: 'book' }] }));

    const response = await invoke(post(body, a.token, { 'Content-Type': 'text/plain' }));

    expect(response.status).toBe(403);
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('PARSE 5 — a body the gate accepts but the dispatcher rejects dispatches nothing', async () => {
    const a = tenantA({
      writesOptIn: true,
      access: { user: { library: true, files: true, write: true } },
    });
    await seed(a);
    stubWorld([a]);

    // The gate sees a write tool and passes its policy; the dispatcher rejects
    // the batch because 42 is not a JSON-RPC message. No tool may run.
    const response = await invoke(
      post([toolRpc(1, 'zotero_create_item', { items: [{ itemType: 'book' }] }), 42], a.token),
    );

    expect(response.status).toBe(400);
    expect(mutationCalls()).toHaveLength(0);
    expect(libraryCalls()).toHaveLength(0);
  });

  it('PARSE 6 — a non-string params.name is skipped by the gate and answered as an unknown tool', async () => {
    const a = tenantA({
      writesOptIn: true,
      access: { user: { library: true, files: true, write: true } },
    });
    await seed(a);
    stubWorld([a]);

    const response = await invoke(
      post('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":123,"arguments":{}}}', a.token),
    );
    const body = (await response.json()) as { error?: { message?: string } };

    expect(response.status).toBe(200);
    expect(body.error?.message).toContain('Unknown tool');
    expect(upstreamCalls()).toHaveLength(0);
  });
});

describe('the F5 fixture: a tenant whose own library is unreachable', () => {
  it('F5a — an omitted library is refused rather than falling back to anything', async () => {
    const a = tenantA({ access: { user: { library: false, files: true } } });
    await seed(a);
    stubWorld([a]);

    const { isError, text } = await toolOutcome(await runTool('zotero_search', {}, a.token));

    expect(isError).toBe(true);
    expect(text).toContain('Library not available to this account.');
    expect(libraryCalls()).toHaveLength(0);
  });

  it('F5b — the library list still answers and marks no default', async () => {
    const a = tenantA({ access: { user: { library: false, files: true } } });
    await seed(a);
    stubWorld([a]);

    const { isError, text } = await toolOutcome(await runTool('zotero_libraries', {}, a.token));

    // Decision: `zotero_libraries` is an inventory, so it must not fail because
    // one library is unreachable; it lists the account's own library with "no
    // access" and leaves the [default] marker off. The explicit sentence is the
    // subject of F5c.
    expect(isError).toBe(false);
    expect(text).toContain(`user | ${a.zoteroUserId}`);
    expect(text).toContain('no access');
    expect(text).not.toContain('[default]');
  });

  it.fails('F5c — the list says explicitly that no library is the default (EXPECTED TO FAIL: finding F-5)', async () => {
    const a = tenantA({ access: { user: { library: false, files: true } } });
    await seed(a);
    stubWorld([a]);

    const { text } = await toolOutcome(await runTool('zotero_libraries', {}, a.token));
    expect(text.toLowerCase()).toContain('no default library');
  });
});

describe('a read-only key can still read a PDF', () => {
  function pdfFixture(): Fixture {
    return tenantA({
      writesOptIn: true,
      access: { user: { library: true, files: true, notes: true, write: false } },
    });
  }

  function attachmentWorld(a: Fixture): void {
    stubWorld([a], {
      library: (call) => {
        if (call.url.pathname === `/users/${a.zoteroUserId}/items/ATT`) {
          return Response.json({
            key: 'ATT',
            version: 1,
            data: {
              key: 'ATT',
              itemType: 'attachment',
              filename: 'paper.pdf',
              contentType: 'application/pdf',
              linkMode: 'imported_file',
            },
          });
        }
        if (call.url.pathname === `/users/${a.zoteroUserId}/items/ATT/file`) {
          return new Response(PDF_BYTES, { headers: { 'content-type': 'application/pdf' } });
        }
        throw new Error(`unexpected library path ${call.method} ${call.url.pathname}`);
      },
      render: () =>
        Response.json({
          pageCount: 2,
          rendered: [{ page: 1, width: 100, height: 200, pngBase64: btoa('png-bytes') }],
        }),
    });
  }

  it('PDF 1 — zotero_download_pdf succeeds with user.write=false and uses the tenant prefix', async () => {
    const a = pdfFixture();
    await seed(a);
    attachmentWorld(a);

    const { isError, text } = await toolOutcome(
      await runTool('zotero_download_pdf', { attachmentKey: 'ATT' }, a.token),
    );

    expect(isError).toBe(false);
    const objectKey = `tenants/${a.id}/pdfs/user-${a.zoteroUserId}/ATT/paper.pdf`;
    expect(text).toContain(`Object key: ${objectKey}`);
    expect(await pdfBucket().head(objectKey)).not.toBeNull();
    expect(zoteroCalls().filter((call) => call.method !== 'GET')).toHaveLength(0);
  });

  it('PDF 2 — zotero_pdf_pages succeeds with user.write=false and uses the tenant prefix', async () => {
    const a = pdfFixture();
    await seed(a);
    attachmentWorld(a);

    resetCalls();
    const { isError, text } = await toolOutcome(await runTool('zotero_pdf_pages', { attachmentKey: 'ATT' }, a.token));

    expect(isError).toBe(false);
    const pageKey = `tenants/${a.id}/pdfs/user-${a.zoteroUserId}/ATT/pages/page-1.png`;
    expect(text).toContain(pageKey);
    expect(zoteroCalls().filter((call) => call.method !== 'GET')).toHaveLength(0);
  });
});

describe('refusal strings (review L2)', () => {
  it('L2 — the opt-in refusal and the grant refusal are different sentences; the plan asks for one library denial', async () => {
    const optedOut = tenantA({
      writesOptIn: false,
      access: { user: { library: true, files: true, write: true } },
    });
    const noGrant = tenantA({
      id: 'tenant-nogrant',
      token: 'token-tenant-nogrant',
      zoteroUserId: '1006',
      key: 'zotero-key-tenant-nogrant',
      username: 'Frank',
      writesOptIn: true,
      access: { user: { library: true, files: true, write: false } },
    });
    await seed(optedOut);
    await seed(noGrant);
    stubWorld([optedOut, noGrant]);

    const gate = await runTool('zotero_create_item', { items: [{ itemType: 'book' }] }, optedOut.token);
    const tool = await runTool('zotero_create_item', { items: [{ itemType: 'book' }] }, noGrant.token);
    const gateText = await refusalText(gate);
    const { text: toolText } = await toolOutcome(tool);

    // Today: two sentences. The plan's attack 4 wants library refusals
    // indistinguishable; these are write-policy refusals and name only the
    // caller's own account or grant, so they are not an existence oracle.
    expect(gateText).toBe('Write refused: writes are not enabled for this account.');
    expect(toolText).toContain('Write refused: this Zotero key has no write access');
    expect(toolText).not.toBe(gateText);

    // The tool layer's opt-in sentence is byte-identical to the gate's.
    const access: ZoteroAccess = {
      mode: 'tenant',
      apiKey: noGrant.key,
      tenantId: noGrant.id,
      keyVersion: 1,
      writesOptIn: false,
      reach: { userID: noGrant.zoteroUserId, access: { user: { library: true, write: true } }, groups: [] },
    };
    const direct = await handleMcpPost(
      post(toolRpc(1, 'zotero_create_item', { items: [{ itemType: 'book' }] }), noGrant.token),
      tenantEnv(),
      access,
    );
    expect((await toolOutcome(direct)).text).toBe(`zotero_create_item failed: ${gateText}`);
  });

  it('M1 — an access that omits writesOptIn fails closed at the tool layer', async () => {
    const a = tenantA({
      writesOptIn: true,
      access: { user: { library: true, files: true, write: true } },
    });
    await seed(a);
    stubWorld([a]);

    // The gate always states the field, but `handleMcpPost` accepts an access
    // from any caller. Omission must read as "not opted in", not as the key's
    // grant.
    const access: ZoteroAccess = {
      mode: 'tenant',
      apiKey: a.key,
      tenantId: a.id,
      keyVersion: 1,
      reach: { userID: a.zoteroUserId, access: { user: { library: true, write: true } }, groups: [] },
    };
    const response = await handleMcpPost(
      post(toolRpc(1, 'zotero_create_item', { items: [{ itemType: 'book' }] }), a.token),
      tenantEnv(),
      access,
    );

    const { isError, text } = await toolOutcome(response);
    expect(isError).toBe(true);
    expect(text).toBe('zotero_create_item failed: Write refused: writes are not enabled for this account.');
    expect(upstreamCalls()).toHaveLength(0);
  });
});
