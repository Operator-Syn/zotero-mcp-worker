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
 * Issue #288: the statement's Ko-fi claim panel against a stubbed `POST /connect/donate/claim`. It asks once on mount
 * with an empty body and stays quiet when there is nothing to claim; the fallback field sends the typed address in one
 * request body and nowhere else.
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const SIGN_IN = signInUrl(PRODUCTION_ORIGINS);
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const EMAIL = 'donor@example.com';
const NONE = 'No unclaimed Ko-fi donation matches that address.';
const UNREADABLE = 'The server answered, but not in a shape this page can read.';
const NETWORK =
  'The request did not complete, so it is not known whether the donation was claimed. Check your payments, then try again.';

interface Sent {
  readonly url: URL;
  readonly init: RequestInit;
}

type ClaimAnswer = (body: Record<string, unknown>) => Response | Promise<Response>;

const empty = () => Response.json({ claimed: [], boostUntil: null });

/** The auto claim answers `empty`; a press with a typed email goes to `respond`. */
function fallback(respond: ClaimAnswer): ClaimAnswer {
  return (body) => (body.email === undefined ? empty() : respond(body));
}

function stubServer(
  claim: ClaimAnswer,
  statement: () => Response = () => Response.json({ payments: [], nextCursor: null }),
) {
  const sent: Sent[] = [];
  let statements = 0;
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    sent.push({ url, init: init ?? {} });
    if (url.pathname === '/connect/donate/claim') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return await claim(body);
    }
    if (url.pathname === '/connect/payments') {
      statements += 1;
      return statement();
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  });
  return {
    api: createConnectApi(MCP, stub as unknown as typeof fetch),
    sent,
    statements: () => statements,
  };
}

const claimCalls = (sent: Sent[]) => sent.filter((call) => call.url.pathname === '/connect/donate/claim');
const sentBody = (call: Sent | undefined) => JSON.parse(String(call?.init.body ?? '{}')) as Record<string, unknown>;

async function open(server: ReturnType<typeof stubServer>) {
  render(<PaymentsPage api={server.api} signInHref={SIGN_IN} />);
  return screen.findByLabelText('Ko-fi email') as Promise<HTMLInputElement>;
}

/** Lets an unawaited background response finish its turns. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

/** Every web storage write is recorded; the email must reach none of them. */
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

describe('the background claim on mount', () => {
  it('posts an empty object once, and never again after a re-render or typing', async () => {
    const server = stubServer(() => Response.json({ claimed: [], boostUntil: null }));
    const { rerender } = render(<PaymentsPage api={server.api} signInHref={SIGN_IN} />);
    const field = (await screen.findByLabelText('Ko-fi email')) as HTMLInputElement;
    await waitFor(() => expect(claimCalls(server.sent)).toHaveLength(1));

    const calls = claimCalls(server.sent);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(`${call?.url.origin}${call?.url.pathname}`).toBe(`${MCP}/connect/donate/claim`);
    expect(call?.url.search).toBe('');
    expect(call?.init.method).toBe('POST');
    expect(call?.init.credentials).toBe('include');
    expect(new Headers(call?.init.headers).get('Accept')).toBe('application/json');
    expect(new Headers(call?.init.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(call?.init.body))).toEqual({});

    await userEvent.type(field, EMAIL);
    rerender(<PaymentsPage api={server.api} signInHref={SIGN_IN} />);
    await settle();
    expect(claimCalls(server.sent)).toHaveLength(1);
  });

  it('says the donation is linked, names the boost end and refetches the statement exactly once', async () => {
    const boostUntil = new Date(2027, 0, 20, 12).getTime();
    const server = stubServer(() => Response.json({ claimed: ['3.00'], boostUntil }));
    await open(server);

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('Ko-fi donation linked');
    expect(status.textContent).toContain('3.00');
    expect(status.textContent).toContain(boostLine(boostUntil, Date.now()) as string);
    expect(status.textContent).toContain('2027-01-20');
    await waitFor(() => expect(server.statements()).toBe(2));
    await settle();
    expect(server.statements()).toBe(2);
  });

  it('renders no message and no alert when nothing is waiting to be claimed', async () => {
    const server = stubServer(() => Response.json({ claimed: [], boostUntil: null }));
    const field = await open(server);
    await waitFor(() => expect(claimCalls(server.sent)).toHaveLength(1));
    await settle();

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(server.statements()).toBe(1);
    expect(field.value).toBe('');
  });

  it('stays silent when the background claim fails, while a press reports its own failure', async () => {
    const server = stubServer(() => {
      throw new TypeError('network down');
    });
    const field = await open(server);
    await waitFor(() => expect(claimCalls(server.sent)).toHaveLength(1));
    await settle();

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();

    await userEvent.type(field, EMAIL);
    await userEvent.click(screen.getByRole('button', { name: 'Claim donation' }));
    expect((await screen.findByRole('alert')).textContent).toBe(NETWORK);
    expect(field.value).toBe(EMAIL);
  });

  it('hands the page to its signed-out state when the background claim meets an ended session', async () => {
    const server = stubServer(() => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    render(<PaymentsPage api={server.api} signInHref={SIGN_IN} />);

    expect((await screen.findByRole('alert')).textContent).toBe('Sign in to continue.');
    expect(screen.getByRole('link', { name: 'Sign in with Google' }).getAttribute('href')).toBe(SIGN_IN);
    expect(screen.queryByLabelText('Ko-fi email')).toBeNull();
  });

  it('renders only in the listed phase, so a signed-out visitor sees no field and no claim is asked', async () => {
    const server = stubServer(empty, () => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    render(<PaymentsPage api={server.api} signInHref={SIGN_IN} />);

    expect((await screen.findByRole('alert')).textContent).toBe('Sign in to continue.');
    expect(screen.queryByLabelText('Ko-fi email')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Claim donation' })).toBeNull();
    expect(claimCalls(server.sent)).toHaveLength(0);
  });
});

describe('the fallback field', () => {
  it('posts the typed email in the JSON body with no query string, clears the field and refetches', async () => {
    const boostUntil = new Date(2027, 0, 20, 12).getTime();
    const server = stubServer(fallback(() => Response.json({ claimed: ['5.00'], boostUntil })));
    const field = await open(server);
    await userEvent.type(field, EMAIL);
    await userEvent.click(screen.getByRole('button', { name: 'Claim donation' }));

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('Ko-fi donation linked');
    expect(status.textContent).toContain('5.00');
    expect(status.textContent).toContain(boostLine(boostUntil, Date.now()) as string);
    expect(field.value).toBe('');

    const calls = claimCalls(server.sent);
    expect(calls).toHaveLength(2);
    const press = calls[1];
    expect(`${press?.url.origin}${press?.url.pathname}`).toBe(`${MCP}/connect/donate/claim`);
    expect(press?.url.search).toBe('');
    expect(press?.init.method).toBe('POST');
    expect(press?.init.credentials).toBe('include');
    expect(new Headers(press?.init.headers).get('Accept')).toBe('application/json');
    expect(new Headers(press?.init.headers).get('Content-Type')).toBe('application/json');
    expect(sentBody(press)).toEqual({ email: EMAIL });
    await waitFor(() => expect(server.statements()).toBe(2));
  });

  it('trims the address before it sends it', async () => {
    const server = stubServer(
      fallback(() => Response.json({ claimed: ['2.00'], boostUntil: Date.now() + 86_400_000 })),
    );
    const field = await open(server);
    await userEvent.type(field, `  ${EMAIL}  `);
    await userEvent.click(screen.getByRole('button', { name: 'Claim donation' }));
    await screen.findByRole('status');

    expect(sentBody(claimCalls(server.sent)[1])).toEqual({ email: EMAIL });
  });

  it('presses the button when Enter is typed in the field', async () => {
    const server = stubServer(
      fallback(() => Response.json({ claimed: ['2.00'], boostUntil: Date.now() + 86_400_000 })),
    );
    const field = await open(server);
    await userEvent.type(field, `${EMAIL}{Enter}`);

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('2.00');
  });

  it('sends nothing for an empty field', async () => {
    const server = stubServer(empty);
    const field = await open(server);
    await waitFor(() => expect(claimCalls(server.sent)).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: 'Claim donation' }));
    await settle();
    expect(claimCalls(server.sent)).toHaveLength(1);
    expect(field.value).toBe('');
  });

  it('says no donation matches, and keeps the text in the field', async () => {
    const server = stubServer(fallback(() => Response.json({ claimed: [], boostUntil: null })));
    const field = await open(server);
    await userEvent.type(field, EMAIL);
    await userEvent.click(screen.getByRole('button', { name: 'Claim donation' }));

    expect((await screen.findByRole('alert')).textContent).toBe(NONE);
    expect(field.value).toBe(EMAIL);
    expect(server.statements()).toBe(1);
  });

  it('shows a 400 in the route’s words and keeps the text', async () => {
    const words = 'Send a JSON object with an "email" field.';
    const server = stubServer(fallback(() => Response.json({ error: words }, { status: 400 })));
    const field = await open(server);
    await userEvent.type(field, 'not-an-email');
    await userEvent.click(screen.getByRole('button', { name: 'Claim donation' }));

    expect((await screen.findByRole('alert')).textContent).toBe(words);
    expect(field.value).toBe('not-an-email');
    expect(server.statements()).toBe(1);
  });

  it('returns the page to its signed-out state on a 401, with the way in and no field', async () => {
    const server = stubServer(fallback(() => Response.json({ error: 'Sign in to continue.' }, { status: 401 })));
    const field = await open(server);
    await userEvent.type(field, EMAIL);
    await userEvent.click(screen.getByRole('button', { name: 'Claim donation' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Sign in to continue.');
    expect(screen.getByRole('link', { name: 'Sign in with Google' }).getAttribute('href')).toBe(SIGN_IN);
    expect(screen.queryByLabelText('Ko-fi email')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Claim donation' })).toBeNull();
    expect(field.value).toBe('');
  });

  it('says the answer was unreadable when a 200 is not the promised shape', async () => {
    const server = stubServer(fallback(() => Response.json({ claimed: 'three' })));
    const field = await open(server);
    await userEvent.type(field, EMAIL);
    await userEvent.click(screen.getByRole('button', { name: 'Claim donation' }));

    expect((await screen.findByRole('alert')).textContent).toBe(UNREADABLE);
    expect(field.value).toBe(EMAIL);
  });

  it('refuses a 200 whose boost end is not a number or null', async () => {
    const server = stubServer(fallback(() => Response.json({ claimed: [], boostUntil: 'soon' })));
    const field = await open(server);
    await userEvent.type(field, EMAIL);
    await userEvent.click(screen.getByRole('button', { name: 'Claim donation' }));

    expect((await screen.findByRole('alert')).textContent).toBe(UNREADABLE);
  });

  it('is a button and a fetch, never a native form', async () => {
    const server = stubServer(empty);
    const field = await open(server);
    expect(field.closest('form')).toBeNull();
    expect(screen.getByRole('button', { name: 'Claim donation' }).getAttribute('type')).toBe('button');
    expect(readFileSync(resolve(SRC, 'components/KofiClaim.tsx'), 'utf8')).not.toMatch(/<form|onSubmit/);
  });
});

describe('the email is kept only while it is in the field', () => {
  it('reaches no storage, cookie, URL or query cache, and the field is empty after it is claimed', async () => {
    const writes = watchStorage();
    const cookie = vi.spyOn(Document.prototype, 'cookie', 'set');
    const server = stubServer(
      fallback(() => Response.json({ claimed: ['5.00'], boostUntil: Date.now() + 86_400_000 })),
    );
    const field = await open(server);
    await userEvent.type(field, EMAIL);
    await userEvent.click(screen.getByRole('button', { name: 'Claim donation' }));
    await screen.findByRole('status');

    expect(writes.filter((write) => write.includes(EMAIL))).toEqual([]);
    expect(cookie).not.toHaveBeenCalled();
    expect(window.location.href).not.toContain(EMAIL);
    for (const call of server.sent) {
      expect(call.url.toString()).not.toContain(EMAIL);
      expect(call.url.search).toBe('');
    }
    // The address rode in one request body and nowhere else.
    expect(server.sent.filter((call) => String(call.init.body ?? '').includes(EMAIL))).toHaveLength(1);
    expect(field.value).toBe('');
    expect(document.body.textContent).not.toContain(EMAIL);
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain(EMAIL);
    expect(JSON.stringify(Object.entries(sessionStorage))).not.toContain(EMAIL);
  });

  it('is plain text with the browser told not to remember or correct it', async () => {
    const field = await open(stubServer(empty));
    expect(field.getAttribute('type')).toBe('text');
    expect(field.getAttribute('autocomplete')).toBe('off');
    expect(field.getAttribute('spellcheck')).toBe('false');
  });

  it('is forgotten when the panel goes away', async () => {
    const server = stubServer(
      fallback(() => Response.json({ error: 'Send a JSON object with an "email" field.' }, { status: 400 })),
    );
    const field = await open(server);
    await userEvent.type(field, EMAIL);
    cleanup();
    expect(field.value).toBe('');
  });
});

describe('copy and the CSP', () => {
  it('has no inline style, no exclamation mark and no spaced middle dot', async () => {
    const server = stubServer(() => Response.json({ claimed: ['3.00'], boostUntil: Date.now() + 86_400_000 * 3 }));
    const field = await open(server);
    await screen.findByRole('status');

    const section = field.closest('section');
    expect(section?.querySelectorAll('[style]')).toHaveLength(0);
    expect(section?.textContent).not.toContain('!');
    expect(section?.textContent).not.toContain(' \u00b7 ');
    const source = readFileSync(resolve(SRC, 'components/KofiClaim.tsx'), 'utf8');
    expect(source).not.toMatch(/\bstyle=|<style|localStorage|sessionStorage|document\.cookie/);
  });
});
