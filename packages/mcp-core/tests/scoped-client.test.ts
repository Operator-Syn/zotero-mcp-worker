import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpCoreEnv } from '../src/env';
import { handleMcpPost } from '../src/mcp';
import { asText, findTool } from '../src/tools';
import {
  clearLibraryCache,
  listLibraries,
  resolveTarget,
  singleTenantAccess,
  tenantReach,
  type ZoteroAccess,
} from '../src/zotero';

/**
 * The tenant boundary at the Zotero client and the tools.
 *
 * Every test names the leak it would miss: a request that leaves with another
 * tenant's key, a library the caller's key cannot reach, a refusal that confirms
 * the library exists, or metadata served from another tenant's cache entry.
 */

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

let calls: Call[] = [];

/** Record every outbound request; a handler that throws proves nothing was sent. */
function stubFetch(handler: (call: Call) => Response): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const call: Call = {
        method: init?.method ?? 'GET',
        url: new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url),
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      return handler(call);
    }),
  );
}

const OWN = '111';
const REACHABLE = '222';
const FOREIGN = '999';

/**
 * Tenant A: its own library plus group 222. Group 999 is a membership the key
 * cannot reach, which is exactly the case a membership-based name lookup gets
 * wrong. The deployment env carries no credential for this call.
 */
function tenantA(overrides: Partial<ZoteroAccess> = {}): ZoteroAccess {
  return {
    mode: 'tenant',
    apiKey: 'tenant-a-key',
    tenantId: 'tenant-a',
    keyVersion: 1,
    reach: {
      userID: OWN,
      access: { user: { library: true, write: true }, groups: { [REACHABLE]: { library: true } } },
      groups: [
        { id: REACHABLE, name: 'Lab A' },
        { id: FOREIGN, name: 'B Lab' },
      ],
    },
    ...overrides,
  };
}

function tool(name: string) {
  const found = findTool(name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected a refusal, but the call resolved');
}

const keyCalls = () => calls.filter((call) => call.url.pathname === '/keys/current');

/** A key that can read its own library and group 222. */
const KEY_BODY = {
  userID: Number(OWN),
  username: 'tenant-a',
  access: { user: { library: true }, groups: { [REACHABLE]: { library: true } } },
};
const GROUPS_BODY = [{ id: Number(REACHABLE), data: { name: 'Lab A' } }];

beforeEach(() => {
  clearLibraryCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tenant library resolution', () => {
  it('refuses another library by id, name and path shape without a single request and without naming it', async () => {
    stubFetch(() => {
      throw new Error('a refusal must not reach Zotero');
    });

    for (const selector of [FOREIGN, 'B Lab', `/groups/${FOREIGN}`, `users/${FOREIGN}`, `user:${FOREIGN}`]) {
      const message = await rejection(resolveTarget(env as unknown as McpCoreEnv, tenantA(), selector));
      expect(message).toContain('Library not available to this account');
      // A leak here would name the unreachable id or confirm its existence.
      expect(message).not.toContain(FOREIGN);
      expect(message).not.toContain('B Lab');
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses the same selector through a real tool before any Zotero request', async () => {
    stubFetch(() => {
      throw new Error('a refusal must not reach Zotero');
    });

    const message = await rejection(
      tool('zotero_search').run(env as unknown as McpCoreEnv, { library: FOREIGN }, undefined, tenantA()),
    );
    expect(message).toContain('Library not available to this account');
    expect(message).not.toContain(FOREIGN);
    // The leak would be a GET /groups/999 sent with tenant A's key.
    expect(calls).toHaveLength(0);
  });

  it("resolves an omitted library to the account's own library, never the deployment default", async () => {
    const deceptive = {
      ...env,
      ZOTERO_LIBRARY_TYPE: 'group',
      ZOTERO_LIBRARY_ID: FOREIGN,
    } as unknown as McpCoreEnv;
    stubFetch((call) => {
      if (call.url.pathname === `/users/${OWN}/items/top`) return Response.json([]);
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });

    const text = await asText(await tool('zotero_search').run(deceptive, {}, undefined, tenantA()));

    expect(text).toContain('No items matched');
    expect(calls.map((call) => call.url.pathname)).toEqual([`/users/${OWN}/items/top`]);
    for (const call of calls) {
      expect(call.headers.get('Zotero-API-Key')).toBe('tenant-a-key');
      expect(call.url.pathname).not.toContain(FOREIGN);
    }
  });

  it('resolves a reachable group by id and by name, with the tenant key on every request', async () => {
    stubFetch((call) => {
      if (call.url.pathname === `/groups/${REACHABLE}/items/top`) return Response.json([]);
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });

    for (const selector of [REACHABLE, 'Lab A']) {
      await tool('zotero_search').run(env as unknown as McpCoreEnv, { library: selector }, undefined, tenantA());
    }

    expect(calls.map((call) => call.url.pathname)).toEqual([
      `/groups/${REACHABLE}/items/top`,
      `/groups/${REACHABLE}/items/top`,
    ]);
    for (const call of calls) expect(call.headers.get('Zotero-API-Key')).toBe('tenant-a-key');
  });

  it('threads a tenant access through the JSON-RPC handler and refuses before any request', async () => {
    stubFetch(() => {
      throw new Error('a refusal must not reach Zotero');
    });
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'zotero_search', arguments: { library: FOREIGN } },
      }),
    });

    const response = await handleMcpPost(request, env as unknown as McpCoreEnv, tenantA());
    const payload = (await response.json()) as {
      result?: { isError?: boolean; content?: { text?: string }[] };
    };
    const text = payload.result?.content?.[0]?.text ?? '';

    expect(response.status).toBe(200);
    expect(payload.result?.isError).toBe(true);
    expect(text).toContain('Library not available to this account');
    expect(text).not.toContain(FOREIGN);
    expect(calls).toHaveLength(0);
  });

  it('fails closed when a tenant access has no reachable set', async () => {
    stubFetch(() => {
      throw new Error('failing closed must not reach Zotero');
    });
    const withoutReach = { ...tenantA(), reach: undefined };

    await expect(resolveTarget(env as unknown as McpCoreEnv, withoutReach, 'me')).rejects.toThrow(
      /missing its reachable set/,
    );
    expect(calls).toHaveLength(0);
  });

  it('marks the account library, not a deployment default, in zotero_libraries', async () => {
    stubFetch((call) => {
      if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
      if (call.url.pathname === `/users/${OWN}/groups`) return Response.json(GROUPS_BODY);
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });

    const text = await asText(
      await tool('zotero_libraries').run(env as unknown as McpCoreEnv, {}, undefined, tenantA()),
    );
    const lines = text.split('\n');
    const marked = lines.filter((line) => line.includes('[default]'));

    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatch(new RegExp(`^user \\| ${OWN} \\|`));
  });
});

describe('metadata cache identity', () => {
  beforeEach(() => {
    stubFetch((call) => {
      if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
      if (call.url.pathname === `/users/${OWN}/groups`) return Response.json(GROUPS_BODY);
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });
  });

  it('shares one fetch per tenant and version, and none across tenants even with the same key', async () => {
    const sameKey = 'shared-key';
    const a1 = tenantA({ tenantId: 'a', keyVersion: 1, apiKey: sameKey });
    const b1 = tenantA({ tenantId: 'b', keyVersion: 1, apiKey: sameKey });
    const a2 = tenantA({ tenantId: 'a', keyVersion: 2, apiKey: sameKey });

    await listLibraries(a1);
    await listLibraries(a1);
    expect(keyCalls()).toHaveLength(1);

    // A cache keyed by the key alone would serve tenant A's entry to B here.
    await listLibraries(b1);
    expect(keyCalls()).toHaveLength(2);

    await listLibraries(a1);
    expect(keyCalls()).toHaveLength(2);

    // A cache keyed by tenant alone would ignore the credential version.
    await listLibraries(a2);
    expect(keyCalls()).toHaveLength(3);
  });

  it('refetches when the key changes under the same tenant and version', async () => {
    await listLibraries(tenantA({ apiKey: 'key-one' }));
    await listLibraries(tenantA({ apiKey: 'key-two' }));

    expect(keyCalls()).toHaveLength(2);
    // A cache without the key fingerprint would keep serving the first key's
    // metadata and never send the replacement.
    expect(keyCalls().map((call) => call.headers.get('Zotero-API-Key'))).toEqual(['key-one', 'key-two']);
  });

  it('shares one in-flight fetch between concurrent callers of the same tenant', async () => {
    const access = tenantA();
    await Promise.all([listLibraries(access), listLibraries(access)]);
    expect(keyCalls()).toHaveLength(1);
  });
});

describe('single-tenant adapter', () => {
  it('still builds the deployment credential and default resolver it always did', async () => {
    const access = singleTenantAccess(env as unknown as McpCoreEnv);
    expect(access.mode).toBe('single-tenant');
    expect(access.apiKey).toBe('test-zotero-key');
    expect(access.tenantId).toBe('single-tenant');
  });
});

// ---------------------------------------------------------------------------
// Review round 2, F4: a credential that carries apiKey and tenantId but
// declares no mode is refused. Before this guard it was read as an access with
// `mode: undefined`, skipped the tenant branch, and resolved against whichever
// library the deployment default pointed at.
// ---------------------------------------------------------------------------

describe('an access-shaped credential with no mode', () => {
  it('refuses instead of falling through to the deployment default', async () => {
    stubFetch(() => {
      throw new Error('a mode-less credential must not reach Zotero');
    });
    const noMode = { apiKey: 'tenant-a-key', tenantId: 'tenant-a', keyVersion: 1 } as unknown as ZoteroAccess;

    await expect(rejection(listLibraries(noMode))).resolves.toMatch(/no valid mode/);
    expect(calls).toHaveLength(0);
  });

  it('refuses an access whose mode is a value it does not know', async () => {
    stubFetch(() => {
      throw new Error('an unknown mode must not reach Zotero');
    });
    const wrongMode = { ...tenantA(), mode: 'deployment' } as unknown as ZoteroAccess;

    await expect(rejection(listLibraries(wrongMode))).resolves.toMatch(/no valid mode/);
    expect(calls).toHaveLength(0);
  });

  it('still serves a tenant whose mode is one it knows', async () => {
    stubFetch((call) => {
      if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
      if (call.url.pathname === `/users/${OWN}/groups`) return Response.json(GROUPS_BODY);
      throw new Error(`unexpected ${call.url.pathname}`);
    });

    const libraries = await listLibraries(tenantA());
    expect(libraries.some((library) => library.id === OWN)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Review round 2, F7: one cached fetch answers "what can this key reach".
// tenantReach exists so the tenant gate has no reason to call /keys/current or
// /users/<id>/groups itself, where a second answer could disagree inside the
// cache TTL and change a routing decision.
// ---------------------------------------------------------------------------

describe('the reachable set has one source', () => {
  it('serves tenantReach and listLibraries from a single upstream fetch', async () => {
    stubFetch((call) => {
      if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
      if (call.url.pathname === `/users/${OWN}/groups`) return Response.json(GROUPS_BODY);
      throw new Error(`unexpected ${call.url.pathname}`);
    });

    const reach = await tenantReach(tenantA());
    const libraries = await listLibraries(tenantA());

    // Two GETs in total, not four: the second caller reused the cached entry.
    expect(calls).toHaveLength(2);
    expect(reach.userID).toBe(OWN);
    expect(reach.access.groups?.[REACHABLE]?.library).toBe(true);
    expect(libraries.find((library) => library.id === REACHABLE)?.name).toBe('Lab A');
  });
});
