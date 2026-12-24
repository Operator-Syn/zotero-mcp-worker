import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PaymentsPage } from '~/components/PaymentsPage';
import { boostLine } from '~/components/UsagePanel';
import { createConnectApi } from '~/lib/api';
import { PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * Issue #279: the statement's redeem field against a stubbed `POST /connect/donate/redeem`. The route's sentences are the
 * page's, a spent code refetches the statement, and the code is never anywhere but the field and one request body.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const SIGN_IN = signInUrl(PRODUCTION_ORIGINS);
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const CODE = '3F3E-VSMG-QJK5-R8VG-PTFS-0AVT-G8';
const REFUSED = 'That code is not valid, has already been used or was typed wrong.';

interface Sent {
  readonly url: URL;
  readonly init: RequestInit;
}

function stubServer(redeem: () => Response | Promise<Response>) {
  const sent: Sent[] = [];
  let statements = 0;
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    sent.push({ url, init: init ?? {} });
    if (url.pathname === '/connect/donate/redeem') return redeem();
    if (url.pathname === '/connect/donate/claim') return Response.json({ claimed: [], boostUntil: null });
    statements += 1;
    return Response.json({ payments: [], nextCursor: null });
  });
  return {
    api: createConnectApi(MCP, stub as unknown as typeof fetch),
    sent,
    statements: () => statements,
  };
}

const redeemCalls = (sent: Sent[]) => sent.filter((call) => call.url.pathname === '/connect/donate/redeem');

async function open(server: ReturnType<typeof stubServer>) {
  render(<PaymentsPage api={server.api} signInHref={SIGN_IN} />);
  return screen.findByLabelText('Code') as Promise<HTMLInputElement>;
}

/** Every web storage and cookie write is recorded; the code must reach none of them. */
function watchStorage() {
  const writes: string[] = [];
  for (const name of ['setItem']) {
    vi.spyOn(Storage.prototype, name as 'setItem').mockImplementation((key, value) => {
      writes.push(`${key}=${value}`);
    });
  }
  return writes;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('pressing Redeem', () => {
  it('posts the code in a JSON body to the route, with the cookie and no query string', async () => {
    const server = stubServer(() => Response.json({ amount: '25.00', boostUntil: Date.now() + 86_400_000 * 30 }));
    const field = await open(server);
    await userEvent.type(field, CODE);
    await userEvent.click(screen.getByRole('button', { name: 'Redeem' }));
    await screen.findByRole('status');

    const calls = redeemCalls(server.sent);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(`${call?.url.origin}${call?.url.pathname}`).toBe(`${MCP}/connect/donate/redeem`);
    expect(call?.url.search).toBe('');
    expect(call?.init.method).toBe('POST');
    expect(call?.init.credentials).toBe('include');
    expect(new Headers(call?.init.headers).get('Accept')).toBe('application/json');
    expect(new Headers(call?.init.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(call?.init.body))).toEqual({ code: CODE });
  });

  it('sends nothing for an empty field', async () => {
    const server = stubServer(() => Response.json({}));
    await open(server);
    await userEvent.click(screen.getByRole('button', { name: 'Redeem' }));
    expect(redeemCalls(server.sent)).toHaveLength(0);
  });

  it('is a button and a fetch, never a native form', async () => {
    const server = stubServer(() => Response.json({}));
    const field = await open(server);
    expect(field.closest('form')).toBeNull();
    expect(screen.getByRole('button', { name: 'Redeem' }).getAttribute('type')).toBe('button');
    expect(readFileSync(resolve(SRC, 'components/RedeemCode.tsx'), 'utf8')).not.toMatch(/<form|onSubmit/);
  });
});

describe('a spent code', () => {
  it('says what the server answered, clears the field and asks for the statement again', async () => {
    const boostUntil = new Date(2027, 0, 20, 12).getTime();
    const server = stubServer(() => Response.json({ amount: '25.00', boostUntil }));
    const field = await open(server);
    expect(server.statements()).toBe(1);
    await userEvent.type(field, CODE);
    await userEvent.click(screen.getByRole('button', { name: 'Redeem' }));

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('25.00');
    expect(status.textContent).toContain(boostLine(boostUntil, Date.now()) as string);
    expect(status.textContent).toContain('2027-01-20');
    expect(field.value).toBe('');
    await waitFor(() => expect(server.statements()).toBe(2));
  });
});

describe('a refusal', () => {
  it('shows the route’s sentence as sent and keeps the text in the field', async () => {
    const server = stubServer(() => Response.json({ error: REFUSED }, { status: 422 }));
    const field = await open(server);
    await userEvent.type(field, 'WRONG');
    await userEvent.click(screen.getByRole('button', { name: 'Redeem' }));

    expect((await screen.findByRole('alert')).textContent).toBe(REFUSED);
    expect(field.value).toBe('WRONG');
    expect(server.statements()).toBe(1);
  });

  it('shows a 400 in the route’s words too', async () => {
    const words = 'Send a JSON object with a "code" field.';
    const server = stubServer(() => Response.json({ error: words }, { status: 400 }));
    const field = await open(server);
    await userEvent.type(field, 'X');
    await userEvent.click(screen.getByRole('button', { name: 'Redeem' }));
    expect((await screen.findByRole('alert')).textContent).toBe(words);
    expect(field.value).toBe('X');
  });
});

describe('a session that ended', () => {
  it('returns the page to its signed-out state, with the way in and no field', async () => {
    const server = stubServer(() => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    const field = await open(server);
    await userEvent.type(field, CODE);
    await userEvent.click(screen.getByRole('button', { name: 'Redeem' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Sign in to continue.');
    expect(screen.getByRole('link', { name: 'Sign in with Google' }).getAttribute('href')).toBe(SIGN_IN);
    expect(screen.queryByLabelText('Code')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Redeem' })).toBeNull();
  });
});

describe('a request that never completed', () => {
  it('says so in the app’s own words and keeps the text', async () => {
    const server = stubServer(() => {
      throw new TypeError('network down');
    });
    const field = await open(server);
    await userEvent.type(field, CODE);
    await userEvent.click(screen.getByRole('button', { name: 'Redeem' }));

    expect((await screen.findByRole('alert')).textContent).toBe(
      'The request did not complete, so it is not known whether the code was spent. Check your payments, then try again.',
    );
    expect(field.value).toBe(CODE);
  });

  it('says the answer was unreadable when a 200 is not the promised shape', async () => {
    const server = stubServer(() => Response.json({ amount: 25 }));
    const field = await open(server);
    await userEvent.type(field, CODE);
    await userEvent.click(screen.getByRole('button', { name: 'Redeem' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The server answered, but not in a shape this page can read.',
    );
  });
});

describe('the code is a secret while it is in the field', () => {
  it('reaches no storage, cookie, URL or query cache, and the field is empty after it is spent', async () => {
    const writes = watchStorage();
    const cookie = vi.spyOn(Document.prototype, 'cookie', 'set');
    const server = stubServer(() => Response.json({ amount: '25.00', boostUntil: Date.now() + 86_400_000 }));
    const field = await open(server);
    await userEvent.type(field, CODE);
    await userEvent.click(screen.getByRole('button', { name: 'Redeem' }));
    await screen.findByRole('status');

    expect(writes.filter((write) => write.includes(CODE))).toEqual([]);
    expect(cookie).not.toHaveBeenCalled();
    expect(window.location.href).not.toContain(CODE);
    for (const call of server.sent) {
      expect(call.url.toString()).not.toContain(CODE);
      expect(call.url.search).toBe('');
    }
    // The code rode in one request body and nowhere else.
    expect(server.sent.filter((call) => String(call.init.body ?? '').includes(CODE))).toHaveLength(1);
    expect(field.value).toBe('');
    expect(document.body.textContent).not.toContain(CODE);
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain(CODE);
    expect(JSON.stringify(Object.entries(sessionStorage))).not.toContain(CODE);
  });

  it('is plain text with the browser told not to remember or correct it', async () => {
    const field = await open(stubServer(() => Response.json({})));
    expect(field.getAttribute('type')).toBe('text');
    expect(field.getAttribute('autocomplete')).toBe('off');
    expect(field.getAttribute('spellcheck')).toBe('false');
  });

  it('is forgotten when the panel goes away', async () => {
    const server = stubServer(() => Response.json({ error: REFUSED }, { status: 422 }));
    const field = await open(server);
    await userEvent.type(field, CODE);
    cleanup();
    expect(field.value).toBe('');
  });
});

describe('copy and the CSP', () => {
  it('has no inline style, no exclamation mark and no spaced middle dot', async () => {
    const server = stubServer(() => Response.json({ amount: '25.00', boostUntil: Date.now() + 86_400_000 * 3 }));
    const field = await open(server);
    await userEvent.type(field, CODE);
    await userEvent.click(screen.getByRole('button', { name: 'Redeem' }));
    await screen.findByRole('status');

    const section = field.closest('section');
    expect(section?.querySelectorAll('[style]')).toHaveLength(0);
    expect(section?.textContent).not.toContain('!');
    expect(section?.textContent).not.toContain(' \u00b7 ');
    const source = readFileSync(resolve(SRC, 'components/RedeemCode.tsx'), 'utf8');
    expect(source).not.toMatch(/\bstyle=|<style|localStorage|sessionStorage|document\.cookie/);
  });
});
