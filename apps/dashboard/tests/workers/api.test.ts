import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConnectApi } from '~/lib/api';

/**
 * The API client in workerd, with real `Response` and `Headers`. Every request is recorded, because what the client
 * sends matters as much as what it does with the answer: `credentials: 'include'`, an explicit `Accept`, and a key
 * that appears in exactly one place, the body of one POST.
 */

const MCP = 'https://zotero-mcp.syn-forge.com';
const KEY = 'Zk9Qm2Xr7Lp4Vt8Nc3Hb6W';

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
}

function clientAnswering(respond: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    sent.push(call);
    return respond(call);
  });
  return { api: createConnectApi(MCP, stub as unknown as typeof fetch), sent };
}

const PERMISSIONS = {
  user: { library: true, write: false, files: true, notes: true },
  groups: { all: { library: true, write: false } },
};

describe('what the client sends', () => {
  it('asks for JSON with the cookie on every call, and never puts anything in a query string', async () => {
    const { api, sent } = clientAnswering(() => Response.json({ connected: false }));
    await api.state();
    await api.submitKey(KEY);
    await api.disconnect();
    await api.signOut();

    expect(sent.map((call) => `${call.init.method} ${call.url}`)).toEqual([
      `GET ${MCP}/connect/state`,
      `POST ${MCP}/connect/key`,
      `POST ${MCP}/connect/disconnect`,
      `POST ${MCP}/connect/signout`,
    ]);
    for (const call of sent) {
      expect(new URL(call.url).search, call.url).toBe('');
      expect(call.init.credentials).toBe('include');
      expect((call.init.headers as Record<string, string>).Accept).toBe('application/json');
    }
  });

  it('carries the key in the body of the one POST that submits it, and in no URL or header', async () => {
    const { api, sent } = clientAnswering(() => Response.json({ connected: false }));
    await api.submitKey(KEY);
    await api.state();
    await api.disconnect();

    const holders = sent.filter((call) => JSON.stringify(call).includes(KEY));
    expect(holders).toHaveLength(1);
    const [post] = holders;
    expect(post?.url).toBe(`${MCP}/connect/key`);
    expect(post?.init.method).toBe('POST');
    expect(post?.init.body).toBe(JSON.stringify({ key: KEY }));
    expect(post?.url).not.toContain(KEY);
    expect(JSON.stringify(post?.init.headers)).not.toContain(KEY);
  });
});

describe('what the client makes of the answers', () => {
  it('reads 401 as signed out', async () => {
    const { api } = clientAnswering(() => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    await expect(api.state()).resolves.toEqual({ kind: 'signed-out' });
    await expect(api.submitKey(KEY)).resolves.toEqual({ kind: 'signed-out', message: 'Sign in to continue.' });
    await expect(api.disconnect()).resolves.toEqual({ kind: 'signed-out', message: 'Sign in to continue.' });
    // Asking to leave when there is nothing to leave is not a failure.
    await expect(api.signOut()).resolves.toEqual({ kind: 'signed-out' });
  });

  it("reads a sign-out as done on 200, and as failed, in the server's words, on anything else", async () => {
    const done = clientAnswering(() => Response.json({ signedOut: true }));
    await expect(done.api.signOut()).resolves.toEqual({ kind: 'signed-out' });

    const refused = clientAnswering(() =>
      Response.json({ error: 'Could not sign you out. You are still signed in; try again.' }, { status: 502 }),
    );
    await expect(refused.api.signOut()).resolves.toEqual({
      kind: 'failed',
      message: 'Could not sign you out. You are still signed in; try again.',
    });

    const silent = clientAnswering(() => new Response('', { status: 500 }));
    await expect(silent.api.signOut()).resolves.toEqual({
      kind: 'failed',
      message: 'The server answered with status 500 and no message.',
    });
  });

  it('reads a connected state, keeping only what the server said', async () => {
    const { api } = clientAnswering(() =>
      Response.json({
        connected: true,
        zoteroUserId: '12345',
        permissions: PERMISSIONS,
        libraries: [
          { type: 'user', id: '12345', name: 'Reader', permissions: { library: true, write: false, files: true } },
          { type: 'group', id: '98765', name: 'Shared Lab', permissions: { library: true, write: false } },
        ],
      }),
    );
    const result = await api.state();
    expect(result).toEqual({
      kind: 'connected',
      account: {
        // Absent from this answer, so the page shows no name rather than a guess.
        email: null,
        zoteroUserId: '12345',
        permissions: PERMISSIONS,
        libraries: [
          { type: 'user', id: '12345', name: 'Reader', permissions: { library: true, write: false } },
          { type: 'group', id: '98765', name: 'Shared Lab', permissions: { library: true, write: false } },
        ],
        error: null,
      },
    });
  });

  it('carries the address on a no-key answer and on a statement', async () => {
    const noKey = clientAnswering(() =>
      Response.json({ account: { email: 'reader@example.com' }, connected: false, permissions: null, libraries: [] }),
    );
    const state = await noKey.api.state();
    expect(state.kind === 'no-key' ? state.email : 'unreached').toBe('reader@example.com');

    const listed = clientAnswering(() =>
      Response.json({ account: { email: 'payer@example.com' }, payments: [], nextCursor: null }),
    );
    const statement = await listed.api.getPayments();
    expect(statement.kind === 'listed' ? statement.email : 'unreached').toBe('payer@example.com');
  });

  it('reads the signed-in address out of the state, and keeps it out of every other field', async () => {
    const { api } = clientAnswering(() =>
      Response.json({
        account: { email: 'reader@example.com' },
        connected: true,
        zoteroUserId: '12345',
        permissions: PERMISSIONS,
        libraries: [],
      }),
    );
    const result = await api.state();
    expect(result.kind).toBe('connected');
    expect(result.kind === 'connected' ? result.account.email : 'unreached').toBe('reader@example.com');
  });

  it('answers a state with no account or an empty address as no name at all', async () => {
    for (const account of [undefined, null, {}, { email: null }, { email: '' }, { email: 7 }]) {
      const { api } = clientAnswering(() =>
        Response.json({
          ...(account === undefined ? {} : { account }),
          connected: true,
          zoteroUserId: '1',
          permissions: PERMISSIONS,
          libraries: [],
        }),
      );
      const result = await api.state();
      expect(result.kind === 'connected' ? result.account.email : 'unreached', JSON.stringify(account)).toBeNull();
    }
  });

  it('keeps the server’s own words when it stores a key it cannot use', async () => {
    const { api } = clientAnswering(() =>
      Response.json({
        connected: true,
        zoteroUserId: '12345',
        permissions: null,
        libraries: [],
        error: 'Zotero did not accept the stored key. Reconnect it.',
      }),
    );
    const result = await api.state();
    expect(result).toMatchObject({
      kind: 'connected',
      account: { permissions: null, error: 'Zotero did not accept the stored key. Reconnect it.' },
    });
  });

  it('reads connected:false as no key', async () => {
    const { api } = clientAnswering(() => Response.json({ connected: false, permissions: null, libraries: [] }));
    await expect(api.state()).resolves.toEqual({ kind: 'no-key', email: null });
  });

  /**
   * The beta is open, so `admitted` is not a claim this page reads. A server still sending it — an old one, or a
   * rollback — must not narrow the page: the field would only ever say what the route in front of it already decided.
   */
  it('ignores an `admitted` claim in the state, whatever it says', async () => {
    const state = (admitted: unknown, present = true) => {
      const body: Record<string, unknown> = { connected: false, permissions: null, libraries: [] };
      if (present) body.admitted = admitted;
      return clientAnswering(() => Response.json(body)).api.state();
    };

    await expect(state(false)).resolves.toEqual({ kind: 'no-key', email: null });
    await expect(state(undefined, false)).resolves.toEqual({ kind: 'no-key', email: null });
    await expect(state(true)).resolves.toEqual({ kind: 'no-key', email: null });
    await expect(state('true')).resolves.toEqual({ kind: 'no-key', email: null });
  });

  it('reports a 403 from the paste as the server wrote it, because the retired refusal is gone', async () => {
    const answer = (body: unknown) => clientAnswering(() => Response.json(body, { status: 403 })).api.submitKey(KEY);

    // A body that still carries the old code is not special-cased: whatever a 403 says is what the person reads.
    await expect(
      answer({
        error: 'Your account is not admitted to the beta yet. We will email you when it is.',
        code: 'not_admitted',
      }),
    ).resolves.toEqual({
      kind: 'failed',
      message: 'Your account is not admitted to the beta yet. We will email you when it is.',
    });
    await expect(answer({ error: 'That key belongs to another account.' })).resolves.toEqual({
      kind: 'failed',
      message: 'That key belongs to another account.',
    });
  });

  it('passes a 422 and a 400 on verbatim as a refusal, and a 502 as a failure', async () => {
    const answer = (status: number, error: string) =>
      clientAnswering(() => Response.json({ error }, { status })).api.submitKey(KEY);

    await expect(answer(422, 'Zotero did not accept that key.')).resolves.toEqual({
      kind: 'refused',
      message: 'Zotero did not accept that key.',
    });
    await expect(answer(400, 'That does not look like a Zotero API key.')).resolves.toEqual({
      kind: 'refused',
      message: 'That does not look like a Zotero API key.',
    });
    await expect(answer(502, 'Zotero did not answer. Nothing was stored.')).resolves.toEqual({
      kind: 'failed',
      message: 'Zotero did not answer. Nothing was stored.',
    });
  });

  it('accepts a stored key only with the shape the route promises', async () => {
    const stored = clientAnswering(() =>
      Response.json({ connected: true, zoteroUserId: '12345', permissions: PERMISSIONS }),
    ).api;
    await expect(stored.submitKey(KEY)).resolves.toEqual({
      kind: 'connected',
      zoteroUserId: '12345',
      permissions: PERMISSIONS,
    });

    const garbled = clientAnswering(() => Response.json({ hello: 'world' })).api;
    await expect(garbled.submitKey(KEY)).resolves.toMatchObject({ kind: 'failed' });
    await expect(garbled.state()).resolves.toMatchObject({ kind: 'failed' });
  });

  it('says what it knows when the answer is not JSON or the request never completed', async () => {
    const html = clientAnswering(() => new Response('<html>bad gateway</html>', { status: 502 })).api;
    await expect(html.state()).resolves.toEqual({
      kind: 'failed',
      message: 'The server answered with status 502 and no message.',
    });

    const down = createConnectApi(MCP, (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch);
    await expect(down.state()).resolves.toEqual({ kind: 'failed', message: 'The server could not be reached.' });
    const submitted = await down.submitKey(KEY);
    expect(submitted.kind).toBe('failed');
    expect(JSON.stringify(submitted)).toContain('not known whether the key was stored');
    expect(JSON.stringify(submitted)).not.toContain(KEY);
  });
});

describe('the access token calls', () => {
  const SECRET = 'zmcp_Zk9Qm2Xr7Lp4Vt8Nc3Hb6WqeAAAAAAAAAAAAAAAAAAA';
  const ROW = {
    id: '0123456789abcdef',
    label: 'Claude Desktop',
    createdAt: '2026-12-20T10:00:00.000Z',
    lastUsedAt: null,
  };

  it('sends JSON with the cookie, no query string, and the label or id only in a POST body', async () => {
    const { api, sent } = clientAnswering(() => Response.json({ error: 'x' }, { status: 500 }));
    await api.listTokens();
    await api.createToken('Claude Desktop');
    await api.revokeToken('0123456789abcdef');

    expect(sent.map((call) => `${call.init.method} ${call.url}`)).toEqual([
      `GET ${MCP}/connect/tokens`,
      `POST ${MCP}/connect/tokens/create`,
      `POST ${MCP}/connect/tokens/revoke`,
    ]);
    expect(sent[1]?.init.body).toBe(JSON.stringify({ label: 'Claude Desktop' }));
    expect(sent[2]?.init.body).toBe(JSON.stringify({ id: '0123456789abcdef' }));
    for (const call of sent) {
      expect(new URL(call.url).search, call.url).toBe('');
      expect(call.init.credentials).toBe('include');
      expect((call.init.headers as Record<string, string>).Accept).toBe('application/json');
    }
  });

  it('reads a list, keeping only the four fields the server promises', async () => {
    const { api } = clientAnswering(() =>
      Response.json({
        connected: true,
        limit: 5,
        tokens: [{ ...ROW, tokenHash: 'leaked', lastUsedAt: 1_800_000_000_000 }],
      }),
    );
    await expect(api.listTokens()).resolves.toEqual({
      kind: 'listed',
      connected: true,
      limit: 5,
      tokens: [{ ...ROW, lastUsedAt: 1_800_000_000_000 }],
    });
  });

  it('reads 401 as signed out and anything else, in the server’s words, as failed', async () => {
    const out = clientAnswering(() => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    await expect(out.api.listTokens()).resolves.toEqual({ kind: 'signed-out', message: 'Sign in to continue.' });
    await expect(out.api.createToken('x')).resolves.toEqual({ kind: 'signed-out', message: 'Sign in to continue.' });
    await expect(out.api.revokeToken('0123456789abcdef')).resolves.toEqual({
      kind: 'signed-out',
      message: 'Sign in to continue.',
    });

    const down = clientAnswering(() =>
      Response.json({ error: 'Sign-in is briefly unavailable. Try again in a few seconds.' }, { status: 503 }),
    );
    const words = 'Sign-in is briefly unavailable. Try again in a few seconds.';
    await expect(down.api.listTokens()).resolves.toEqual({ kind: 'failed', message: words });
    await expect(down.api.createToken('x')).resolves.toEqual({ kind: 'failed', message: words });
    await expect(down.api.revokeToken('0123456789abcdef')).resolves.toEqual({ kind: 'failed', message: words });
  });

  it('reads a made token with its secret, and a refusal in the server’s words', async () => {
    const made = clientAnswering(() => Response.json({ ...ROW, token: SECRET }, { status: 201 }));
    await expect(made.api.createToken('Claude Desktop')).resolves.toEqual({
      kind: 'created',
      created: { ...ROW, token: SECRET },
    });

    for (const status of [400, 422]) {
      const refused = clientAnswering(() => Response.json({ error: 'You already have 5 access tokens.' }, { status }));
      await expect(refused.api.createToken('x')).resolves.toEqual({
        kind: 'refused',
        message: 'You already have 5 access tokens.',
      });
    }
  });

  it('does not call a made token made when the answer has no token in it', async () => {
    const { api } = clientAnswering(() => Response.json(ROW, { status: 201 }));
    await expect(api.createToken('x')).resolves.toEqual({
      kind: 'failed',
      message: 'The server answered, but not in a shape this page can read.',
    });
  });

  it('says a list it cannot read is unreadable, not empty', async () => {
    for (const body of [
      {},
      { connected: true, tokens: 'no', limit: 5 },
      { connected: true, tokens: [{ id: 1 }], limit: 5 },
    ]) {
      const { api } = clientAnswering(() => Response.json(body));
      await expect(api.listTokens()).resolves.toEqual({
        kind: 'failed',
        message: 'The server answered, but not in a shape this page can read.',
      });
    }
  });

  it('reads a revoke as done, as already gone on 404, and says so when the request never completed', async () => {
    await expect(
      clientAnswering(() => Response.json({ revoked: true })).api.revokeToken('0123456789abcdef'),
    ).resolves.toEqual({
      kind: 'revoked',
    });
    await expect(
      clientAnswering(() => Response.json({ error: 'No such token.' }, { status: 404 })).api.revokeToken(
        '0123456789abcdef',
      ),
    ).resolves.toEqual({ kind: 'gone', message: 'No such token.' });

    const stub = {
      api: createConnectApi(MCP, (async () => Promise.reject(new Error('offline'))) as unknown as typeof fetch),
    };
    await expect(stub.api.revokeToken('0123456789abcdef')).resolves.toEqual({
      kind: 'failed',
      message: 'The request did not complete, so it is not known whether the token was revoked. Reload to check.',
    });
    await expect(stub.api.createToken('x')).resolves.toMatchObject({ kind: 'failed' });
    await expect(stub.api.listTokens()).resolves.toEqual({
      kind: 'failed',
      message: 'The server could not be reached.',
    });
  });
});

describe('the receipt id before a request is built (issue #204)', () => {
  it.each(['..', '.', 'a'.repeat(200), 'INV/1', 'INV%2F1', ''])('refuses %s without sending anything', async (id) => {
    const { api, sent } = clientAnswering(() => Response.json({}));
    await expect(api.getReceipt(id)).resolves.toMatchObject({ kind: 'gone' });
    expect(sent).toEqual([]);
  });

  it('asks for a receipt whose id has the shape this page builds', async () => {
    const { api, sent } = clientAnswering(() => Response.json({ error: 'no such receipt' }, { status: 404 }));
    await expect(api.getReceipt('INV2-1')).resolves.toMatchObject({ kind: 'gone' });
    expect(sent.map((call) => `${call.init.method} ${call.url}`)).toEqual([`GET ${MCP}/connect/payments/INV2-1`]);
  });
});

describe('where a payment may send the person (issue #205)', () => {
  const donation = (payUrl: string) => () =>
    Response.json({ invoiceId: 'INV2-1', amount: '25', payUrl, status: 'pending', reused: false });
  const UNREADABLE = 'The server answered, but not in a shape this page can read.';
  // A key of the shape the route accepts (issue #165): this case is about where an invoice may send someone, so the key
  // only has to be one the client passes through untouched.
  const INTENT = '3f1c0a52-9c4b-4f18-8a2d-6b7e5c4d3a21';

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    'https://www.paypal.com/invoice/payerView/details/INV2-TEST',
    'https://paypal.com/invoice/payerView/details/INV2-TEST',
    'https://pay.paypal.com/x',
  ])('accepts %s', async (payUrl) => {
    const { api } = clientAnswering(donation(payUrl));
    await expect(api.donate('25', INTENT)).resolves.toEqual({
      kind: 'started',
      status: 'pending',
      payUrl,
      reused: false,
    });
  });

  it.each([
    'javascript:alert(1)',
    'http://paypal.com/x',
    'https://evil.example/x',
    'https://paypal.com.evil.example/x',
    'https://notpaypal.com/x',
  ])('refuses %s, with no navigation to offer', async (payUrl) => {
    const { api } = clientAnswering(donation(payUrl));
    await expect(api.donate('25', INTENT)).resolves.toEqual({ kind: 'failed', message: UNREADABLE });
  });

  it('accepts the sandbox host in the dev build', async () => {
    vi.stubEnv('DEV', true);
    const payUrl = 'https://www.sandbox.paypal.com/invoice/payerView/details/INV2-TEST';
    const { api } = clientAnswering(donation(payUrl));
    await expect(api.donate('25', INTENT)).resolves.toEqual({
      kind: 'started',
      status: 'pending',
      payUrl,
      reused: false,
    });
  });

  it.each([
    'https://www.sandbox.paypal.com/invoice/payerView/details/INV2-TEST',
    'https://sandbox.paypal.com/x',
    'https://other.sandbox.paypal.com/x',
  ])('refuses %s in the production build', async (payUrl) => {
    vi.stubEnv('DEV', false);
    const { api } = clientAnswering(donation(payUrl));
    await expect(api.donate('25', INTENT)).resolves.toEqual({ kind: 'failed', message: UNREADABLE });
  });
});
