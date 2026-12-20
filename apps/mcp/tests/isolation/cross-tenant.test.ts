import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLibraryCache } from '../../src/zotero';
import {
  captureConsole,
  credentialOf,
  type Fixture,
  MASTER_SECRET_BASE64,
  moveCredential,
  mutationCalls,
  refusalText,
  resetSchema,
  runTool,
  seed,
  stubWorld,
  tenantA,
  tenantB,
  toolOutcome,
  upstreamCalls,
} from '../helpers/isolation';

/**
 * Plan section 2, rows 16-21: concurrent tenants, revocation, moved
 * ciphertext, error text and logs. Rows 16-18 are the cross-tenant cache and
 * credential cases; 20 and 21 are the disclosure cases.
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

function searchItem(owner: string, title: string) {
  return {
    key: `K-${owner}`,
    version: 1,
    data: {
      key: `K-${owner}`,
      itemType: 'journalArticle',
      title,
      date: '2020',
      creators: [{ creatorType: 'author', lastName: owner }],
    },
  };
}

describe('cross-tenant state', () => {
  it('ROW 16 — 24 interleaved calls on one isolate each see only their own tenant’s metadata and library', async () => {
    const a = tenantA();
    const b = tenantB();
    await seed(a);
    await seed(b);
    stubWorld([a, b], {
      delay: () => Math.floor(Math.random() * 4),
      library: (call, fixture) => {
        if (call.url.pathname === `/users/${fixture.zoteroUserId}/items/top`) {
          return Response.json([searchItem(fixture.id, `own-${fixture.id}`)], {
            headers: { 'Total-Results': '1' },
          });
        }
        const lab = fixture.groups[0]?.id ?? '';
        if (call.url.pathname === `/groups/${lab}/items/top`) {
          return Response.json([searchItem(fixture.id, `lab-${fixture.id}`)], {
            headers: { 'Total-Results': '1' },
          });
        }
        throw new Error(`unexpected library path ${call.url.pathname}`);
      },
    });

    const tasks: { fixture: Fixture; selector: string | undefined }[] = [];
    for (let index = 0; index < 12; index += 1) {
      tasks.push({ fixture: a, selector: index % 2 === 0 ? undefined : 'Lab' });
      tasks.push({ fixture: b, selector: index % 2 === 0 ? 'Lab' : undefined });
    }

    const results = await Promise.all(
      tasks.map(async ({ fixture, selector }) => {
        const args = selector === undefined ? {} : { library: selector };
        return { fixture, selector, outcome: await toolOutcome(await runTool('zotero_search', args, fixture.token)) };
      }),
    );

    for (const { fixture, selector, outcome } of results) {
      const other = fixture.id === a.id ? b : a;
      expect(outcome.isError, `${fixture.id} ${selector ?? 'omitted'}`).toBe(false);
      expect(outcome.text, `${fixture.id} ${selector ?? 'omitted'}`).toContain(
        selector === undefined ? `own-${fixture.id}` : `lab-${fixture.id}`,
      );
      expect(outcome.text, `${fixture.id} ${selector ?? 'omitted'}`).not.toContain(other.id);
    }

    for (const call of upstreamCalls()) {
      expect([a.key, b.key], `key on ${call.url.pathname}`).toContain(call.key);
      if (call.key === a.key) {
        expect(call.url.pathname).not.toContain(`/${b.zoteroUserId}/`);
        expect(call.url.pathname).not.toContain(`/groups/${b.groups[0]?.id ?? '222'}`);
      }
      if (call.key === b.key) {
        expect(call.url.pathname).not.toContain(`/${a.zoteroUserId}/`);
        expect(call.url.pathname).not.toContain(`/groups/${a.groups[0]?.id ?? '111'}`);
      }
    }
  });

  it('ROW 17 — a key revoked at Zotero is stamped revoked, refused after the TTL, and stays refused', async () => {
    const a = tenantA();
    await seed(a);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T00:00:00.000Z'));

    let revokedAtZotero = false;
    stubWorld([a], {
      keysCurrent: () => (revokedAtZotero ? new Response('{"error":"key revoked"}', { status: 403 }) : undefined),
      library: () => Response.json([], { headers: { 'Total-Results': '0' } }),
    });

    const first = await toolOutcome(await runTool('zotero_search', {}, a.token));
    expect(first.isError).toBe(false);
    expect(upstreamCalls().length).toBe(3);

    revokedAtZotero = true;
    const beforeExpiry = upstreamCalls().length;
    vi.setSystemTime(new Date(Date.now() + 61_000));

    const second = await runTool('zotero_search', {}, a.token);
    expect(second.status).toBe(403);
    expect(await refusalText(second)).toContain('No Zotero key is linked');
    expect(upstreamCalls().length).toBe(beforeExpiry + 1);
    expect(upstreamCalls().at(-1)?.url.pathname).toBe('/keys/current');
    expect((await credentialOf(a.id))?.revokedAt).not.toBeNull();

    const afterRevocation = upstreamCalls().length;
    const third = await runTool('zotero_search', {}, a.token);
    expect(third.status).toBe(403);
    expect(upstreamCalls().length).toBe(afterRevocation);
  });

  it('ROW 18 — a ciphertext moved into another tenant’s row does not decrypt and is refused with zero requests', async () => {
    const a = tenantA();
    const b = tenantB();
    await seed(a);
    await seed(b);
    const original = await credentialOf(a.id);
    expect(original).not.toBeNull();
    await moveCredential(a.id, b.id);
    expect((await credentialOf(b.id))?.ciphertext).toBe(original?.ciphertext);

    stubWorld([a, b]);
    const response = await runTool('zotero_search', {}, b.token);

    expect(response.status).toBe(403);
    expect(await refusalText(response)).toContain('No Zotero key is linked');
    expect(upstreamCalls()).toHaveLength(0);
  });
});

describe('disclosure', () => {
  it('ROW 20 — a Zotero 403 body reaches neither the model nor the log', async () => {
    const a = tenantA({ writesOptIn: true });
    await seed(a);
    stubWorld([a], {
      library: () =>
        new Response('{"error":"Forbidden for library 4444 and key FRAGMENT-DO-NOT-SHOW"}', {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    });

    const capture = captureConsole();
    try {
      const { isError, text } = await toolOutcome(await runTool('zotero_search', {}, a.token));
      expect(isError).toBe(true);
      // The write path reports Zotero's per-object explanation, so it needs the
      // same guarantee: a 403 body is never relayed there either.
      const write = await toolOutcome(
        await runTool('zotero_create_item', { items: [{ itemType: 'book', title: 'x' }] }, a.token),
      );
      expect(write.isError).toBe(true);
      const logs = capture.lines.join('\n');
      expect(logs).not.toContain('FRAGMENT-DO-NOT-SHOW');
      expect(logs).not.toContain('4444');
      expect(text).not.toContain('FRAGMENT-DO-NOT-SHOW');
      expect(text).not.toContain('4444');
      expect(write.text).not.toContain('FRAGMENT-DO-NOT-SHOW');
      expect(write.text).not.toContain('4444');
      // Body prose, not just the two tokens: no part of the upstream text is
      // relayed, so a redaction that only masks the fixture's values fails too.
      expect(text).not.toContain('Forbidden');
      expect(write.text).not.toContain('Forbidden');
    } finally {
      capture.restore();
    }
  });

  it('ROW 20b — a write tool refuses a 403 body without relaying it or faking an unknown outcome', async () => {
    const a = tenantA({ writesOptIn: true });
    await seed(a);
    const libraryId = '9009';
    const keyFragment = 'SECRET-KEY-FRAGMENT';
    stubWorld([a], {
      library: () =>
        new Response(`{"error":"Forbidden: library ${libraryId} holds key ${keyFragment}"}`, {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    });

    const create = await toolOutcome(
      await runTool('zotero_create_item', { items: [{ itemType: 'book', title: 'x' }] }, a.token),
    );
    const update = await toolOutcome(
      await runTool(
        'zotero_update_item',
        { items: [{ key: 'ITEMKEY1', fields: { title: 'y' }, version: 1 }] },
        a.token,
      ),
    );

    // The writes reached the stub. Without this, a refusal made before any
    // request would let the disclosure assertions pass untested.
    expect(mutationCalls().map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      'POST /users/1001/items',
      'PATCH /users/1001/items/ITEMKEY1',
    ]);

    for (const write of [create, update]) {
      expect(write.isError).toBe(true);
      expect(write.text).not.toContain(libraryId);
      expect(write.text).not.toContain(keyFragment);
      expect(write.text).not.toContain('Forbidden');
      // A 403 is definite: "may have succeeded" would invite a retry that
      // cannot help, and an empty detail must not leave the line starting at
      // the dash.
      expect(write.text).toContain('write was refused');
      expect(write.text).not.toContain('may have succeeded');
      const failureLine = write.text.split('\n').find((line) => line.startsWith('FAILED ')) ?? '';
      expect(failureLine).toMatch(/^FAILED [^:]+: (?:403 )?[A-Za-z0-9]/);
    }
  });

  it('ROW 21 — no key, ciphertext or master secret appears in a log line or a response', async () => {
    const a = tenantA();
    const readOnly = tenantA({
      id: 'tenant-ro',
      token: 'token-tenant-ro',
      zoteroUserId: '1003',
      key: 'zotero-key-tenant-ro',
      username: 'Carol',
      status: 'read_only',
      writesOptIn: true,
      access: { user: { library: true, files: true, write: true } },
    });
    const missing = tenantA({
      id: 'tenant-missing',
      token: 'token-tenant-missing',
      zoteroUserId: '1004',
      key: 'zotero-key-tenant-missing',
      username: 'Dave',
      credential: null,
    });
    const suspended = tenantA({
      id: 'tenant-suspended',
      token: 'token-tenant-suspended',
      zoteroUserId: '1005',
      key: 'zotero-key-tenant-suspended',
      username: 'Eve',
      status: 'suspended',
      credential: 'bogus',
    });
    for (const fixture of [a, readOnly, missing, suspended]) await seed(fixture);
    const stored = await credentialOf(a.id);

    stubWorld([a, readOnly], {
      library: () => Response.json([], { headers: { 'Total-Results': '0' } }),
    });

    const capture = captureConsole();
    const responses: Response[] = [];
    try {
      responses.push(await runTool('zotero_search', {}, a.token));
      responses.push(await runTool('zotero_search', { library: '999' }, a.token));
      responses.push(
        await runTool('zotero_create_item', { items: [{ itemType: 'book', title: 'T' }] }, readOnly.token),
      );
      responses.push(await runTool('zotero_search', {}, missing.token));
      responses.push(await runTool('zotero_search', {}, suspended.token));
    } finally {
      capture.restore();
    }

    const texts = await Promise.all(responses.map(async (response) => (await toolOutcome(response)).text));
    const visible = [...texts, ...capture.lines].join('\n');
    for (const secret of [
      a.key,
      readOnly.key,
      missing.key,
      suspended.key,
      stored?.ciphertext ?? '',
      stored?.iv ?? '',
      MASTER_SECRET_BASE64,
    ]) {
      expect(secret.length).toBeGreaterThan(0);
      expect(visible, `leaked ${secret.slice(0, 8)}`).not.toContain(secret);
    }
    expect(visible).not.toContain('Zotero-API-Key');
  });
});
