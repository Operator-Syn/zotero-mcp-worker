import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLibraryCache } from '../../src/zotero';
import {
  type Fixture,
  libraryCalls,
  resetCalls,
  resetSchema,
  runTool,
  seed,
  stubWorld,
  tenantA,
  tenantB,
  tenantEnv,
  toolOutcome,
  upstreamCalls,
} from '../helpers/isolation';

/**
 * Plan section 2, rows 1-8 and 19: every selector that must not resolve, driven
 * through the real handler with two tenants whose keys and user ids differ.
 *
 * The stub in `stubWorld` throws when a fixture's key is presented for a path
 * it does not own, so a resolution leak is a named failure at the leak, not a
 * later assertion about text. "Zero library requests" means the metadata fetch
 * the gate performs is allowed; no `/users/...` or `/groups/...` path is.
 */

beforeEach(async () => {
  clearLibraryCache();
  await resetSchema();
  vi.useRealTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const emptyItems = () => Response.json([], { headers: { 'Total-Results': '0' } });

async function denialOf(response: Response, label: string): Promise<string> {
  const { isError, text } = await toolOutcome(response);
  expect(isError, label).toBe(true);
  expect(text, label).toContain('Library not available to this account.');
  return text;
}

describe('selector resolution', () => {
  it('ROW 1 — a group id the key cannot reach is denied with zero library requests', async () => {
    const a = tenantA();
    await seed(a);
    stubWorld([a]);

    const response = await runTool('zotero_search', { library: '999' }, a.token);
    await denialOf(response, 'group 999');

    expect(libraryCalls()).toHaveLength(0);
  });

  it("ROW 2 — another user's personal library is denied in every spelling", async () => {
    const a = tenantA();
    const b = tenantB();
    await seed(a);
    await seed(b);
    stubWorld([a, b]);

    const spellings = [b.zoteroUserId, `user:${b.zoteroUserId}`, `/users/${b.zoteroUserId}`, `users/${b.zoteroUserId}`];
    for (const selector of spellings) {
      const response = await runTool('zotero_search', { library: selector }, a.token);
      await denialOf(response, selector);
    }

    expect(libraryCalls()).toHaveLength(0);
    expect(upstreamCalls().filter((call) => call.url.pathname.includes(b.zoteroUserId))).toHaveLength(0);
    expect(upstreamCalls().filter((call) => call.key === b.key)).toHaveLength(0);
  });

  it('ROW 3 — a group name matching nothing is denied and the list shows only A’s libraries', async () => {
    const a = tenantA({ access: { user: { library: true, files: true } }, groups: [{ id: '111', name: 'Lab' }] });
    const b = tenantB();
    await seed(a);
    await seed(b);
    stubWorld([a, b]);

    const denied = await denialOf(await runTool('zotero_search', { library: 'No Such Group' }, a.token), 'no match');
    expect(libraryCalls()).toHaveLength(0);

    const list = await runTool('zotero_libraries', {}, a.token);
    const { text } = await toolOutcome(list);
    expect(text).toContain('user');
    expect(text).toContain(a.zoteroUserId);
    expect(text).not.toContain(b.zoteroUserId);
    expect(text).not.toContain(b.groups[0]?.id ?? '(missing group id)');
    expect(denied).not.toContain(b.username);
  });

  it('ROW 4 — a name the key cannot reach is denied with text identical to row 3', async () => {
    // A is a member of "Lab", but the key has no groups entry and no `all`
    // wildcard: membership is not reach. The deny text must not distinguish
    // "exists but not yours" from "does not exist".
    const a = tenantA({ access: { user: { library: true, files: true } }, groups: [{ id: '111', name: 'Lab' }] });
    await seed(a);
    stubWorld([a]);

    const missing = await denialOf(await runTool('zotero_search', { library: 'No Such Group' }, a.token), 'missing');
    const unreachable = await denialOf(await runTool('zotero_search', { library: 'Lab' }, a.token), 'unreachable');

    expect(unreachable).toBe(missing);
    expect(libraryCalls()).toHaveLength(0);
  });

  it('ROW 5 — a valid group id belonging to another tenant is denied as if it did not exist', async () => {
    const a = tenantA();
    const b = tenantB();
    await seed(a);
    await seed(b);
    stubWorld([a, b]);

    const miss = await denialOf(await runTool('zotero_search', { library: '999' }, a.token), 'nonexistent');
    resetCalls();
    const denied = await denialOf(
      await runTool('zotero_search', { library: b.groups[0]?.id ?? '222' }, a.token),
      'B group',
    );

    // A real id belonging to another tenant and a nonexistent id are the same
    // answer: no existence oracle.
    expect(denied).toBe(miss);
    expect(libraryCalls()).toHaveLength(0);
    expect(upstreamCalls().filter((call) => call.url.pathname.includes(b.groups[0]?.id ?? '222'))).toHaveLength(0);
  });

  it('ROW 6 — an omitted library resolves to A’s own library while every deployment default is in the env', async () => {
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

    const polluted = tenantEnv({
      ZOTERO_LIBRARY_TYPE: 'group',
      ZOTERO_LIBRARY_ID: b.groups[0]?.id ?? '222',
      ZOTERO_USER_ID: a.zoteroUserId,
      ZOTERO_API_KEY: 'operator-deployment-key',
    });
    const response = await runTool('zotero_search', {}, a.token, polluted);
    const { isError, text } = await toolOutcome(response);

    expect(isError).toBe(false);
    expect(text).toContain('No items matched');
    for (const call of upstreamCalls()) {
      expect(call.key).toBe(a.key);
      expect(call.key).not.toBe('operator-deployment-key');
      expect(call.url.pathname).not.toContain(`/groups/${b.groups[0]?.id ?? '222'}/`);
    }
    expect(upstreamCalls().map((call) => call.url.pathname)).toContain(`/users/${a.zoteroUserId}/items/top`);

    // Variant: no deployment defaults at all. Still A's own library.
    resetCalls();
    const bare = tenantEnv({ ZOTERO_LIBRARY_TYPE: '', ZOTERO_LIBRARY_ID: '', ZOTERO_USER_ID: '' });
    const bareResponse = await runTool('zotero_search', {}, a.token, bare);
    expect((await toolOutcome(bareResponse)).text).toContain('No items matched');
    expect(upstreamCalls().map((call) => call.url.pathname)).toContain(`/users/${a.zoteroUserId}/items/top`);
  });

  it('ROW 7 — a key with empty access.groups resolves its own library and denies the listed group', async () => {
    const a = tenantA({
      access: { user: { library: true, files: true } },
      groups: [{ id: '111', name: 'Lab' }],
    });
    await seed(a);
    stubWorld([a], {
      library: (call) => {
        if (call.url.pathname === `/users/${a.zoteroUserId}/items/top`) return emptyItems();
        throw new Error(`unexpected library path ${call.url.pathname}`);
      },
    });

    const own = await toolOutcome(await runTool('zotero_search', {}, a.token));
    expect(own.isError).toBe(false);
    expect(own.text).toContain('No items matched');

    resetCalls();
    await denialOf(await runTool('zotero_search', { library: '111' }, a.token), 'group id');
    await denialOf(await runTool('zotero_search', { library: 'Lab' }, a.token), 'group name');
    expect(libraryCalls()).toHaveLength(0);
    expect(upstreamCalls().filter((call) => call.url.pathname.startsWith(`/groups/`))).toHaveLength(0);
  });

  it('ROW 8 — groups.all with library:false denies the group and still serves the own library', async () => {
    const a = tenantA({
      access: { user: { library: true, files: true }, groups: { all: { library: false, write: false } } },
      groups: [{ id: '111', name: 'Lab' }],
    });
    await seed(a);
    stubWorld([a], {
      library: (call) => {
        if (call.url.pathname === `/users/${a.zoteroUserId}/items/top`) return emptyItems();
        throw new Error(`unexpected library path ${call.url.pathname}`);
      },
    });

    const own = await toolOutcome(await runTool('zotero_search', {}, a.token));
    expect(own.isError).toBe(false);

    resetCalls();
    await denialOf(await runTool('zotero_search', { library: '111' }, a.token), 'group id');
    await denialOf(await runTool('zotero_search', { library: 'Lab' }, a.token), 'group name');
    expect(libraryCalls()).toHaveLength(0);
  });

  it('ROW 19 — selector shapes follow one rule: trim, exact id, path-like refusal, ambiguity over reachable only', async () => {
    const a: Fixture = tenantA({
      access: {
        user: { library: true, files: true },
        groups: {
          '111': { library: true, write: false },
          '333': { library: true, write: false },
          '444': { library: false, write: false },
        },
      },
      groups: [
        { id: '111', name: 'Lab Alpha' },
        { id: '333', name: 'Lab Beta' },
        { id: '444', name: 'Lab Gamma' },
      ],
    });
    await seed(a);
    stubWorld([a], {
      library: (call) => {
        if (/^\/(users|groups)\/\d+\/items\/top$/.test(call.url.pathname)) return emptyItems();
        throw new Error(`unexpected library path ${call.url.pathname}`);
      },
    });

    const ownSelectors = ['', '   ', '0', 'me', 'user', 'mine'];
    for (const selector of ownSelectors) {
      resetCalls();
      const { isError, text } = await toolOutcome(await runTool('zotero_search', { library: selector }, a.token));
      expect(isError, `selector ${JSON.stringify(selector)}`).toBe(false);
      expect(text, `selector ${JSON.stringify(selector)}`).toContain('No items matched');
      expect(
        libraryCalls().map((call) => call.url.pathname),
        `selector ${JSON.stringify(selector)}`,
      ).toEqual([`/users/${a.zoteroUserId}/items/top`]);
    }

    // Trim happens once, then ids compare as exact strings: `111 ` is 111;
    // `0111` is not.
    resetCalls();
    const padded = await toolOutcome(await runTool('zotero_search', { library: '111 ' }, a.token));
    expect(padded.isError).toBe(false);
    expect(libraryCalls().map((call) => call.url.pathname)).toEqual(['/groups/111/items/top']);

    const deniedSelectors = ['0111', '١١١', '1e3', '111/items', '../groups/999', 'groups:999', 'a'.repeat(10_000)];
    for (const selector of deniedSelectors) {
      resetCalls();
      await denialOf(
        await runTool('zotero_search', { library: selector }, a.token),
        `selector ${selector.slice(0, 20)}`,
      );
      expect(libraryCalls(), `selector ${selector.slice(0, 20)}`).toHaveLength(0);
    }

    resetCalls();
    const ambiguous = await toolOutcome(await runTool('zotero_search', { library: 'lab' }, a.token));
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain('ambiguous');
    expect(ambiguous.text).toContain('Lab Alpha');
    expect(ambiguous.text).toContain('Lab Beta');
    expect(ambiguous.text).not.toContain('Lab Gamma');
    expect(ambiguous.text).not.toContain('444');
    expect(libraryCalls()).toHaveLength(0);
  });
});
