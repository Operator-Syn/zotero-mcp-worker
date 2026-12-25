import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { GOOGLE_CLIENT_SECRET } from './helpers';
import type { TokenVariant } from './helpers/google-stub';
import {
  BASE,
  Browser,
  CLAUDE_CALLBACK,
  GOOGLE_CALLBACK,
  type Harness,
  OWNER,
  pkce,
  withHarness,
} from './helpers/oauth-harness';

/**
 * The part a person sees: a page that says who is asking, Google, and the way back. Nothing here issues a credential
 * until the person has approved, signed in as an account on the allow-list, and come back through the same browser.
 * Every way of getting it wrong ends at a page or a redirect that says no, and never at a code.
 */

afterEach(() => setSystemTime());

/** A registered client with an authorization request ready, and the browser that will carry it. */
async function ready(h: Harness, overrides: Record<string, string | undefined> = {}, register = {}) {
  const { clientId } = await h.register(register);
  const challenge = pkce();
  const query = h.authorizeQuery(clientId, challenge.challenge, overrides);
  return { clientId, challenge, query, browser: new Browser() };
}

const noCode = (location: URL | null) => expect(location?.searchParams.has('code') ?? false).toBe(false);

describe('the consent page', () => {
  it('says who is asking and where the access goes, and offers a choice', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { response, html, handle } = await h.openConsent(browser, query);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(html).toContain('Connect Claude to your Zotero library?');
      expect(html).toContain('claude.ai');
      expect(html).toContain('mcp.example.com');
      expect(html).toContain('read-only');
      expect(handle).toMatch(/^[A-Za-z0-9_-]{20,}$/);
      expect(html).toMatch(/<form method="post" action="\/authorize">/);
      expect(html).toContain('value="approve"');
      expect(html).toContain('value="deny"');
    }));

  it('says so when this server can change the library', () =>
    withHarness(
      async (h) => {
        const { query, browser } = await ready(h);
        const { html } = await h.openConsent(browser, query);
        expect(html).toContain('can change your Zotero library');
      },
      { env: { ZOTERO_WRITE_ENABLED: 'true' } },
    ));

  it('warns when the access would go to an app on the same computer', () =>
    withHarness(async (h) => {
      const uri = 'http://127.0.0.1:6274/oauth/callback';
      const { query, browser } = await ready(h, { redirect_uri: uri }, { redirect_uris: [uri] });
      const { html } = await h.openConsent(browser, query);
      expect(html).toContain('an app on this computer');
    }));

  // Claude Code is a native app: it declares `http://localhost/callback` and `http://127.0.0.1/callback` and then sends
  // the port it happens to have (RFC 8252 section 7.3), so the port is ignored for those two names and for nothing else.
  it.each([
    ['localhost', 'http://localhost/callback', 'http://localhost:3118/callback'],
    ['127.0.0.1', 'http://127.0.0.1/callback', 'http://127.0.0.1:53682/callback'],
  ])(
    'matches a loopback app on %s whatever port it was given, and sends the access to that port',
    (_name, registered, used) =>
      withHarness(async (h) => {
        const { query, browser, clientId } = await ready(h, { redirect_uri: used }, { redirect_uris: [registered] });
        const { html } = await h.openConsent(browser, query);
        expect(html).toContain('an app on this computer');
        const signed = await h.signIn({ clientId, pkce: pkce(), browser, query: { redirect_uri: used } });
        expect(signed.location?.origin).toBe(new URL(used).origin);
        expect(signed.location?.pathname).toBe('/callback');
        expect(signed.code).not.toBeNull();
      }),
  );

  it.each([
    ['another path', 'http://localhost:3118/other'],
    ['another host that starts with the same name', 'http://localhost.evil.example:3118/callback'],
    ['a name that only ends with it', 'http://evil-localhost:3118/callback'],
    ['https on the same name', 'https://localhost:3118/callback'],
    ['credentials in front of the name', 'http://localhost:3118@evil.example/callback'],
  ])('does not take %s for the loopback app that registered', (_name, used) =>
    withHarness(async (h) => {
      const { query, browser } = await ready(
        h,
        { redirect_uri: used },
        { redirect_uris: ['http://localhost/callback'] },
      );
      const { response, html } = await h.openConsent(browser, query);
      expect(html).not.toContain('name="handle"');
      expect(response.headers.get('location')).toBeNull();
      expect(response.status).toBeGreaterThanOrEqual(400);
    }),
  );

  it('cannot be put in a frame or cached, gives no referrer to another site, and binds itself to this browser', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { response } = await h.openConsent(browser, query);
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(response.headers.get('cache-control')).toContain('no-store');
      // Not `no-referrer`: that makes a browser send `Origin: null` with the consent form, which the guard refuses.
      expect(response.headers.get('referrer-policy')).toBe('same-origin');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      const cookies = response.headers.getSetCookie();
      expect(cookies.length).toBeGreaterThan(0);
      for (const cookie of cookies) {
        expect(cookie).toMatch(/^__Host-/);
        expect(cookie).toMatch(/; Secure/);
        expect(cookie).toMatch(/; HttpOnly/);
        expect(cookie).toMatch(/; SameSite=Lax/);
        expect(cookie).toMatch(/; Path=\//);
        expect(cookie).not.toMatch(/Domain=/i);
      }
    }));

  it.each([
    '<script>alert(1)</script>',
    '"><img src=x onerror=alert(1)>',
    "'><svg/onload=alert(1)>",
    '</title><script>alert(1)</script>',
    '<style>*{display:none}</style>',
    '&lt;b&gt;already escaped&lt;/b&gt;',
    'Claude\u202e (verified)',
  ])('shows a name the app chose, %j, as text and never as markup', (name) =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h, {}, { client_name: name });
      const { html } = await h.openConsent(browser, query);
      // Whatever the name says, every tag in the page is one of the page's own, and none has an event handler. The
      // name's own characters are escaped, so its `<` and `>` can never open or close one.
      const own = /^<\/?(?:!doctype|html|head|meta|title|style|body|h1|p|strong|form|input|button|small)\b/i;
      for (const tag of html.match(/<[^>]*>/g) ?? []) {
        expect(tag).toMatch(own);
        expect(tag).not.toMatch(/\son[a-z]+\s*=/i);
      }
      expect(html).not.toContain('\u202e');
      expect(html.match(/<style/g)?.length).toBe(1);
      expect(html.match(/<title>(.*)<\/title>/)?.[1] ?? '').not.toContain('<');
    }),
  );

  it('never lets the request itself into the page', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h, { state: '"><script>alert(1)</script>' });
      const { html, response } = await h.openConsent(browser, query);
      expect(response.status).toBe(200);
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('alert(1)');
    }));

  it('is answered at /authorize for GET and POST only', () =>
    withHarness(async (h) => {
      for (const method of ['PUT', 'DELETE', 'PATCH']) {
        const response = await h.send('/authorize', { method });
        expect(response.status).toBe(405);
        expect(response.headers.get('allow')).toBe('GET, POST');
      }
    }));
});

describe('an authorization request that is wrong', () => {
  it.each([
    ['no PKCE challenge', { code_challenge: undefined, code_challenge_method: undefined }],
    ['the plain PKCE method', { code_challenge_method: 'plain' }],
    ['a PKCE method left out', { code_challenge_method: undefined }],
    ['an unknown PKCE method', { code_challenge_method: 'S512' }],
    ['a response type that is not code', { response_type: 'token' }],
    ['no response type', { response_type: undefined }],
    ['a resource that is another server', { resource: 'https://evil.example/mcp' }],
    ['a resource with a path added', { resource: 'https://mcp.example.com/mcp/extra' }],
  ])('goes back to the app with an error for %s, and never to a page that issues a code', (_name, overrides) =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h, overrides);
      const response = await h.send(`/authorize?${query}`, { browser });
      // The redirect address is the registered one, so it is safe to send the error there.
      if (response.status === 302) {
        const location = new URL(response.headers.get('location') ?? '');
        expect(`${location.origin}${location.pathname}`).toBe(CLAUDE_CALLBACK);
        expect(location.searchParams.get('error')).toMatch(
          /^(invalid_request|invalid_target|unsupported_response_type)$/,
        );
        expect(location.searchParams.get('state')).toBe('state-from-claude');
        expect(location.searchParams.get('iss')).toBe(BASE);
        noCode(location);
      } else {
        expect(response.status).toBe(400);
      }
      expect(browser.cookies.size).toBe(0);
    }),
  );

  it('refuses even a client that has a secret when it leaves PKCE out, because S256 is required of everyone', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(
        h,
        { code_challenge: undefined, code_challenge_method: undefined },
        { token_endpoint_auth_method: 'client_secret_post' },
      );
      const response = await h.send(`/authorize?${query}`, { browser });
      expect(response.status).toBe(302);
      const to = new URL(response.headers.get('location') ?? '');
      expect(to.searchParams.get('error')).toBe('invalid_request');
      expect(to.searchParams.get('state')).toBe('state-from-claude');
      noCode(to);
      expect(browser.cookies.size).toBe(0);
    }));

  it.each([
    ['a client nobody registered', { client_id: 'nobody-registered-this' }],
    ['no client', { client_id: undefined }],
    ['a redirect address on another site', { redirect_uri: 'https://evil.example/cb' }],
    ['a redirect address with a path added', { redirect_uri: `${CLAUDE_CALLBACK}/x` }],
    ['a redirect address with a query added', { redirect_uri: `${CLAUDE_CALLBACK}?next=https://evil.example` }],
    ['a redirect address with a slash added', { redirect_uri: `${CLAUDE_CALLBACK}/` }],
    ['a redirect address over http', { redirect_uri: CLAUDE_CALLBACK.replace('https', 'http') }],
    ['a redirect address in capitals', { redirect_uri: CLAUDE_CALLBACK.toUpperCase() }],
    [
      'a redirect address with the right name and another one after an @',
      { redirect_uri: 'https://claude.ai@evil.example/x' },
    ],
    ['no redirect address', { redirect_uri: undefined }],
  ])('shows a page, and goes nowhere, for %s', (_name, overrides) =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h, overrides);
      const response = await h.send(`/authorize?${query}`, { browser });
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(await response.text()).not.toMatch(/<script/);
      expect(browser.cookies.size).toBe(0);
    }),
  );

  it('does not repeat a hostile redirect address back as markup', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h, { redirect_uri: '"><script>alert(1)</script>' });
      const response = await h.send(`/authorize?${query}`, { browser });
      expect(await response.text()).not.toContain('<script>');
    }));

  it('limits how often the page can be asked for', () =>
    withHarness(async (h) => {
      const { query } = await ready(h);
      let refused: Response | null = null;
      for (let i = 0; i < 100 && refused === null; i += 1) {
        const response = await h.send(`/authorize?${query}`);
        if (response.status === 429) refused = response;
      }
      expect(refused).not.toBeNull();
      expect(Number(refused?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(refused?.headers.get('content-type')).toContain('text/html');
    }));
});

describe('the decision', () => {
  it('goes to Google when the person approves, with everything Google needs to answer only this sign-in', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, query);
      const approved = await h.form('/authorize', { handle, decision: 'approve' }, { browser });
      expect(approved.status).toBe(302);
      const to = new URL(approved.headers.get('location') ?? '');
      expect(`${to.origin}${to.pathname}`).toBe(h.google.endpoints.authorizeUrl);
      expect(to.searchParams.get('redirect_uri')).toBe(GOOGLE_CALLBACK);
      expect(to.searchParams.get('scope')).toBe('openid email');
      expect(to.searchParams.get('code_challenge_method')).toBe('S256');
      expect(to.searchParams.get('state')?.length).toBeGreaterThanOrEqual(20);
      expect(to.searchParams.get('nonce')?.length).toBeGreaterThanOrEqual(32);
      // Nothing of the app's own request is sent to Google, and nothing of Google's is kept in the address.
      expect(to.href).not.toContain('state-from-claude');
      expect(to.href).not.toContain('claude.ai');
      // The person's browser now carries what binds the return to it.
      expect(browser.cookies.size).toBeGreaterThan(0);
      expect(approved.headers.get('cache-control')).toContain('no-store');
    }));

  it('sends a different state and nonce to Google every time', () =>
    withHarness(async (h) => {
      const seen = new Set<string>();
      for (let i = 0; i < 3; i += 1) {
        const { query, browser } = await ready(h);
        const { handle } = await h.openConsent(browser, query);
        const approved = await h.form('/authorize', { handle, decision: 'approve' }, { browser });
        const to = new URL(approved.headers.get('location') ?? '');
        seen.add(to.searchParams.get('state') ?? '');
        seen.add(to.searchParams.get('nonce') ?? '');
      }
      expect(seen.size).toBe(6);
    }));

  it('goes back to the app with access_denied when the person declines, and the choice cannot then be reversed', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, query);
      const declined = await h.form('/authorize', { handle, decision: 'deny' }, { browser });
      expect(declined.status).toBe(302);
      const to = new URL(declined.headers.get('location') ?? '');
      expect(`${to.origin}${to.pathname}`).toBe(CLAUDE_CALLBACK);
      expect(to.searchParams.get('error')).toBe('access_denied');
      expect(to.searchParams.get('state')).toBe('state-from-claude');
      expect(to.searchParams.get('iss')).toBe(BASE);
      noCode(to);

      const after = await h.form('/authorize', { handle, decision: 'approve' }, { browser });
      expect(after.status).toBe(400);
      expect(after.headers.get('location')).toBeNull();
    }));

  it('takes nothing from the form but the handle and the choice, so a changed form cannot change where the access goes', () =>
    withHarness(async (h) => {
      const { clientId, challenge, query, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, query);
      const approved = await h.form(
        '/authorize',
        {
          handle,
          decision: 'approve',
          redirect_uri: 'https://evil.example/cb',
          client_id: 'another-client',
          state: 'evil-state',
          resource: 'https://evil.example/mcp',
          code_challenge: 'x'.repeat(43),
        },
        { browser },
      );
      expect(approved.status).toBe(302);
      const back = h.google.approve(approved.headers.get('location') ?? '', OWNER);
      const done = await h.send(`${back.pathname}${back.search}`, { browser });
      const to = new URL(done.headers.get('location') ?? '');
      expect(`${to.origin}${to.pathname}`).toBe(CLAUDE_CALLBACK);
      expect(to.searchParams.get('state')).toBe('state-from-claude');
      // The code is for the request the page was made from: it redeems with that client and that challenge.
      const tokens = await h.exchange(clientId, to.searchParams.get('code') ?? '', challenge.verifier);
      expect(tokens.status).toBe(200);
    }));

  it('accepts an approval once', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, query);
      expect((await h.form('/authorize', { handle, decision: 'approve' }, { browser })).status).toBe(302);
      const again = await h.form('/authorize', { handle, decision: 'approve' }, { browser });
      expect(again.status).toBe(400);
      expect(again.headers.get('location')).toBeNull();
    }));

  it('accepts one approval when two arrive at the same moment', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, query);
      const results = await Promise.all([
        h.form('/authorize', { handle, decision: 'approve' }, { browser }),
        h.form('/authorize', { handle, decision: 'approve' }, { browser }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([302, 400]);
    }));

  it("refuses another browser's approval, which is what a cross-site form would be", () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, query);
      const stranger = new Browser();
      const response = await h.form('/authorize', { handle, decision: 'approve' }, { browser: stranger });
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
      expect(stranger.cookies.size).toBe(0);
    }));

  it.each([
    ['no handle', { decision: 'approve' }],
    ['an empty handle', { handle: '', decision: 'approve' }],
    ['a made-up handle', { handle: 'made-up-handle-0123456789', decision: 'approve' }],
    ['a handle that is very long', { handle: 'a'.repeat(5000), decision: 'approve' }],
  ])('refuses %s', (_name, fields) =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      await h.openConsent(browser, query);
      const response = await h.form('/authorize', fields as Record<string, string>, { browser });
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
    }),
  );

  it.each([
    ['no decision', undefined],
    ['a decision that is neither', 'maybe'],
    ['approve in capitals', 'APPROVE'],
    ['approve with a space', 'approve '],
  ])('does not take %s as an approval, and leaves the page usable', (_name, decision) =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, query);
      const fields: Record<string, string> = decision === undefined ? { handle } : { handle, decision };
      const response = await h.form('/authorize', fields, { browser });
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
      expect((await h.form('/authorize', { handle, decision: 'approve' }, { browser })).status).toBe(302);
    }),
  );

  it('refuses a page that has gone stale', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, query);
      setSystemTime(new Date(Date.now() + 11 * 60 * 1000));
      const response = await h.form('/authorize', { handle, decision: 'approve' }, { browser });
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
    }));

  it('reads at most sixteen kilobytes of a form', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, query);
      const response = await h.form(
        '/authorize',
        { handle, decision: 'approve', padding: 'x'.repeat(40_000) },
        { browser },
      );
      expect(response.status).toBe(413);
    }));

  it('says what it will not do about a form sent in some other way', () =>
    withHarness(async (h) => {
      const { query, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, query);
      const asJson = await h.send('/authorize', {
        method: 'POST',
        browser,
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ handle, decision: 'approve' }),
      });
      expect(asJson.status).toBe(400);
      expect(asJson.headers.get('location')).toBeNull();
    }));
});

describe('coming back from Google', () => {
  it('ends at the app with a code, the app’s own state, and who issued it', () =>
    withHarness(async (h) => {
      const { clientId, challenge } = await ready(h);
      const signed = await h.signIn({ clientId, pkce: challenge });
      expect(signed.response.status).toBe(302);
      const to = signed.location;
      expect(`${to?.origin}${to?.pathname}`).toBe(CLAUDE_CALLBACK);
      expect(to?.searchParams.get('code')).toMatch(/^[A-Za-z0-9._:-]{20,}$/);
      expect(to?.searchParams.get('state')).toBe('state-from-claude');
      expect(to?.searchParams.get('iss')).toBe(BASE);
      expect(signed.response.headers.get('cache-control')).toContain('no-store');
      // The sign-in is over: what bound it to this browser is gone.
      for (const name of signed.browser.cookies.keys()) expect(name).not.toContain('upstream');
      expect(h.google.tokenRequests.length).toBe(1);
    }));

  it('accepts the account with its address in capitals, as Google may write it', () =>
    withHarness(async (h) => {
      const { clientId, challenge } = await ready(h);
      const signed = await h.signIn({ clientId, pkce: challenge, account: { ...OWNER, email: 'Owner@EXAMPLE.com' } });
      expect(signed.code).not.toBeNull();
    }));

  it('accepts any of several allowed accounts, and refuses one that was left out', () =>
    withHarness(
      async (h) => {
        const first = await ready(h);
        const second = await ready(h);
        const third = await ready(h);
        expect((await h.signIn({ clientId: first.clientId, pkce: first.challenge })).code).not.toBeNull();
        const other = { sub: '2', email: 'second@example.com' };
        expect(
          (await h.signIn({ clientId: second.clientId, pkce: second.challenge, account: other })).code,
        ).not.toBeNull();
        const stranger = { sub: '3', email: 'third@example.com' };
        expect(
          (await h.signIn({ clientId: third.clientId, pkce: third.challenge, account: stranger })).code,
        ).toBeNull();
      },
      { env: { OAUTH_ALLOWED_EMAILS: 'owner@example.com, Second@Example.com' } },
    ));

  it('refuses to hand out a code twice for one trip to Google', () =>
    withHarness(async (h) => {
      const { clientId, challenge, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, h.authorizeQuery(clientId, challenge.challenge));
      const approved = await h.form('/authorize', { handle, decision: 'approve' }, { browser });
      const back = h.google.approve(approved.headers.get('location') ?? '', OWNER);
      const target = `${back.pathname}${back.search}`;
      const cookies = new Map(browser.cookies);
      const first = await h.send(target, { browser });
      expect(first.status).toBe(302);
      expect(first.headers.get('location')).toContain('code=');
      // The same address again, even with the same cookies as before: the state has been used.
      const replay = await h.send(target, { browser: Object.assign(new Browser(), { cookies }) });
      expect(replay.status).toBe(400);
      expect(replay.headers.get('location')).toBeNull();
      expect(h.google.tokenRequests.length).toBe(1);
    }));
});

describe('a return that is not the one the person started', () => {
  /** Approves in one browser; the return is made by `carrier`. */
  async function arrive(h: Harness, carrier: Browser | null, tamper?: (url: URL) => void) {
    const { clientId, challenge, browser } = await ready(h);
    const { handle } = await h.openConsent(browser, h.authorizeQuery(clientId, challenge.challenge));
    const approved = await h.form('/authorize', { handle, decision: 'approve' }, { browser });
    const back = h.google.approve(approved.headers.get('location') ?? '', OWNER);
    tamper?.(back);
    return h.send(`${back.pathname}${back.search}`, { browser: carrier ?? browser });
  }

  it('is refused when it comes through another browser, which is login CSRF', () =>
    withHarness(async (h) => {
      const response = await arrive(h, new Browser());
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
      expect(h.google.tokenRequests.length).toBe(0);
    }));

  it.each([
    ['a state nobody issued', (url: URL) => url.searchParams.set('state', 'a'.repeat(43))],
    ['no state', (url: URL) => url.searchParams.delete('state')],
    ['a state that is very long', (url: URL) => url.searchParams.set('state', 'a'.repeat(6000))],
  ])('is refused with %s, before Google is asked anything', (_name, tamper) =>
    withHarness(async (h) => {
      const response = await arrive(h, null, tamper);
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
      expect(h.google.tokenRequests.length).toBe(0);
    }),
  );

  it('is refused when it is late', () =>
    withHarness(async (h) => {
      const { clientId, challenge, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, h.authorizeQuery(clientId, challenge.challenge));
      const approved = await h.form('/authorize', { handle, decision: 'approve' }, { browser });
      const back = h.google.approve(approved.headers.get('location') ?? '', OWNER);
      setSystemTime(new Date(Date.now() + 11 * 60 * 1000));
      const response = await h.send(`${back.pathname}${back.search}`, { browser });
      expect(response.status).toBe(400);
      expect(h.google.tokenRequests.length).toBe(0);
    }));

  it('tells the app when the person turned Google down, and does not call Google', () =>
    withHarness(async (h) => {
      const { clientId, challenge, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, h.authorizeQuery(clientId, challenge.challenge));
      const approved = await h.form('/authorize', { handle, decision: 'approve' }, { browser });
      const state = new URL(approved.headers.get('location') ?? '').searchParams.get('state') ?? '';
      const response = await h.send(`/oauth/google/callback?error=access_denied&state=${encodeURIComponent(state)}`, {
        browser,
      });
      expect(response.status).toBe(302);
      const to = new URL(response.headers.get('location') ?? '');
      expect(to.searchParams.get('error')).toBe('access_denied');
      expect(to.searchParams.get('state')).toBe('state-from-claude');
      noCode(to);
      expect(h.google.tokenRequests.length).toBe(0);
    }));

  it('is refused when Google sent no code', () =>
    withHarness(async (h) => {
      const { clientId, challenge, browser } = await ready(h);
      const { handle } = await h.openConsent(browser, h.authorizeQuery(clientId, challenge.challenge));
      const approved = await h.form('/authorize', { handle, decision: 'approve' }, { browser });
      const state = new URL(approved.headers.get('location') ?? '').searchParams.get('state') ?? '';
      const response = await h.send(`/oauth/google/callback?state=${encodeURIComponent(state)}`, { browser });
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
      expect(h.google.tokenRequests.length).toBe(0);
    }));

  it('allows only GET', () =>
    withHarness(async (h) => {
      for (const method of ['POST', 'PUT', 'DELETE']) {
        expect((await h.send('/oauth/google/callback', { method })).status).toBe(405);
      }
    }));
});

describe('an account that must not get in', () => {
  async function trySignIn(
    h: Harness,
    account: { sub: string; email: string; email_verified?: boolean | string },
    approve = {},
  ) {
    const { clientId, challenge } = await ready(h);
    return h.signIn({ clientId, pkce: challenge, account, approve });
  }

  /** The refusal a person sees: a page, a reason in words, and a way back that says no. */
  function expectRefused(signed: Awaited<ReturnType<typeof trySignIn>>) {
    expect(signed.code).toBeNull();
    expect(signed.response.headers.get('location')).toBeNull();
    expect([400, 403]).toContain(signed.response.status);
    expect(signed.response.headers.get('content-type')).toContain('text/html');
    expect(signed.response.headers.get('x-frame-options')).toBe('DENY');
  }

  it('is told the account is not allowed, by name, with a way back to the app that says no', () =>
    withHarness(async (h) => {
      const signed = await trySignIn(h, { sub: '9', email: 'someone.else@example.com' });
      expectRefused(signed);
      expect(signed.response.status).toBe(403);
      const html = await signed.response.text();
      expect(html).toContain('not allowed');
      expect(html).toContain('someone.else@example.com');
      const back = /href="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&') ?? '';
      expect(back).toContain('error=access_denied');
      expect(back).toContain('state=state-from-claude');
      noCode(new URL(back));
      expect(h.logs.join('\n')).toContain('not on the allow-list');
    }));

  it.each([
    'owner@example.com.evil.example',
    'owner@example.org',
    'owner@sub.example.com',
    'evil+owner@example.com',
    'xowner@example.com',
    'owner@example.comx',
    'owner @example.com',
    ' owner@example.com',
    'owner@example.com ',
    'owner@example.com\n',
    'owner@example.com\u0000',
    'own\u0435r@example.com', // a Cyrillic "е"
    'owner@exampIe.com', // a capital I for the l
    '@example.com',
    'example.com',
    '*',
    '',
  ])('is turned away as %j, though Google vouches for it', (email) =>
    withHarness(async (h) => {
      const signed = await trySignIn(h, { sub: '9', email });
      expectRefused(signed);
    }),
  );

  it.each([
    ['Google says it is not verified', false],
    ['Google says it is verified, in text', 'true'],
    ['Google gives no answer', undefined],
  ])('is turned away when %s, though the address is on the list', (_name, verified) =>
    withHarness(async (h) => {
      const { clientId, challenge } = await ready(h);
      const approve = verified === undefined ? { omit: ['email_verified'] } : { claims: { email_verified: verified } };
      const signed = await h.signIn({ clientId, pkce: challenge, approve });
      expectRefused(signed);
      expect(h.logs.join('\n')).toMatch(/email_unverified/);
    }),
  );

  it.each<[string, TokenVariant]>([
    ['signed with a key Google does not publish', 'wrong-key'],
    ['not signed at all', 'alg-none'],
    ['signed with the public key as a password', 'alg-hmac'],
    ['changed after it was signed', 'tampered'],
  ])('is turned away when the ID token is %s', (_name, variant) =>
    withHarness(async (h) => {
      const { clientId, challenge } = await ready(h);
      const signed = await h.signIn({ clientId, pkce: challenge, approve: { variant } });
      expectRefused(signed);
      expect(h.logs.join('\n')).toMatch(/bad_token/);
    }),
  );

  it.each([
    ['for another sign-in', { nonce: 'the-nonce-of-another-sign-in' }],
    ['for another client', { aud: 'another-client.apps.googleusercontent.com' }],
    ['from another issuer', { iss: 'https://evil.example' }],
    ['already expired', { exp: 1 }],
  ])('is turned away when the ID token is %s', (_name, claims) =>
    withHarness(async (h) => {
      const { clientId, challenge } = await ready(h);
      const signed = await h.signIn({ clientId, pkce: challenge, approve: { claims } });
      expectRefused(signed);
      expect(h.logs.join('\n')).toMatch(/bad_claims/);
    }),
  );

  it('is turned away when Google fails, without a code and without the fault reaching the page', () =>
    withHarness(async (h) => {
      h.google.failNextToken({ status: 500, body: 'internal secret detail from google' });
      const signed = await trySignIn(h, OWNER);
      expectRefused(signed);
      expect(await signed.response.text()).not.toContain('internal secret detail');
      expect(h.logs.join('\n')).toMatch(/exchange_failed/);
    }));

  it('is turned away when Google cannot be reached', () =>
    withHarness(async (h) => {
      h.google.failJwks(503);
      const signed = await trySignIn(h, OWNER);
      expectRefused(signed);
      expect(h.logs.join('\n')).toMatch(/keys_unavailable/);
    }));

  it('is turned away when Google takes too long', async () => {
    await withHarness(
      async (h) => {
        h.google.failNextToken({ status: 200, body: '{}', delayMs: 3000 });
        const started = performance.now();
        const signed = await trySignIn(h, OWNER);
        expectRefused(signed);
        expect(performance.now() - started).toBeLessThan(2500);
      },
      { googleTimeoutMs: 100 },
    );
  });

  it('does not put anything secret on the page, in the address or in the log, whatever went wrong', () =>
    withHarness(async (h) => {
      const signed = await trySignIn(h, { sub: '9', email: 'someone.else@example.com' });
      const everything = [
        await signed.response.text(),
        h.logs.join('\n'),
        [...signed.response.headers].join('\n'),
      ].join('\n');
      expect(everything).not.toContain(GOOGLE_CLIENT_SECRET);
      expect(everything).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
    }));
});

describe('the same person, again', () => {
  it('is remembered by Google’s own identifier, so an address that changes hands does not carry the access with it', () =>
    withHarness(async (h) => {
      const first = await ready(h);
      expect((await h.signIn({ clientId: first.clientId, pkce: first.challenge })).code).not.toBeNull();

      // Someone else now holds the same address at Google: same email, a different account.
      const second = await ready(h);
      const taken = await h.signIn({
        clientId: second.clientId,
        pkce: second.challenge,
        account: { sub: '999999999999999999999', email: OWNER.email },
      });
      expect(taken.code).toBeNull();
      expect([400, 403]).toContain(taken.response.status);
      expect(h.logs.join('\n')).toContain('another Google account');

      // The real one is not locked out.
      const third = await ready(h);
      expect((await h.signIn({ clientId: third.clientId, pkce: third.challenge })).code).not.toBeNull();
    }));

  it('is remembered across a restart', () =>
    withHarness(async (h) => {
      const first = await ready(h);
      expect((await h.signIn({ clientId: first.clientId, pkce: first.challenge })).code).not.toBeNull();
      const again = await h.restart();
      const second = await ready(again);
      const taken = await again.signIn({
        clientId: second.clientId,
        pkce: second.challenge,
        account: { sub: '42', email: OWNER.email },
      });
      expect(taken.code).toBeNull();
    }));

  it('does not pin an account that was turned away', () =>
    withHarness(async (h) => {
      const first = await ready(h);
      const unverified = await h.signIn({
        clientId: first.clientId,
        pkce: first.challenge,
        account: { sub: '42', email: OWNER.email, email_verified: false },
      });
      expect(unverified.code).toBeNull();
      // Had that pinned sub 42, the real owner would now be refused.
      const second = await ready(h);
      expect((await h.signIn({ clientId: second.clientId, pkce: second.challenge })).code).not.toBeNull();
    }));
});
