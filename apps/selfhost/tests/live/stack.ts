/**
 * The self-hosted server and a stand-in for Google, each on a real socket of its own, so a client reaches them the way
 * it would anywhere else: over HTTP, one request at a time, with nothing handed across in memory.
 *
 * What differs from a deployment, and only this: the sign-in goes to the stand-in's address instead of Google's (the
 * one setting `createOAuthAuthenticator` takes for it, never an environment variable), and the public address is the
 * loopback one the server is listening on, because there is no TLS here. The provider library, the file store, the
 * routes, the Host and Origin check and the MCP door are the ones the entry point starts.
 *
 * The stand-in signs in as `stack.account` the moment the browser arrives at its authorization address, as a person
 * who is already signed in to Google and has nothing to choose. Change `stack.account` to sign in as someone else.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config';
import { createOAuthAuthenticator, type OAuthAuthenticator } from '../../src/oauth/authenticator';
import { startMaintenance } from '../../src/oauth/maintenance';
import { OAuthStore } from '../../src/oauth/store';
import { DirectoryObjectStore } from '../../src/object-store';
import { listen, type RunningServer } from '../../src/server';
import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, oauthEnv } from '../helpers';
import { GoogleStub, type StubAccount } from '../helpers/google-stub';
import { Browser } from '../helpers/oauth-harness';

export const LIVE_OWNER: StubAccount = { sub: '110169484474386276334', email: 'owner@example.com' };

export interface LiveOptions {
  /** Settings for the server, over the live defaults (a different mode, a token, more redirect hosts). */
  env?: Record<string, string | undefined>;
}

export interface LiveStack {
  /** The server's public address, which is also where it listens: `http://127.0.0.1:<port>`. */
  base: string;
  /** The MCP endpoint, which is also the one resource tokens are issued for. */
  resource: string;
  google: GoogleStub;
  /** Who the stand-in signs in as. */
  account: StubAccount;
  /** What the server logged. */
  logs: string[];
  authenticator: OAuthAuthenticator;
  oauthStore: OAuthStore;
  stop(): Promise<void>;
}

/** A port nothing is listening on. Between asking and binding it could be taken, so a caller retries a refused bind. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
  const port = probe.port ?? 0;
  await probe.stop(true);
  return port;
}

export async function startLiveStack(options: LiveOptions = {}): Promise<LiveStack> {
  const dir = await mkdtemp(join(tmpdir(), 'eisora-live-'));
  const cleanup: Array<() => Promise<void> | void> = [() => rm(dir, { recursive: true, force: true })];
  try {
    const [googlePort, port] = [await freePort(), await freePort()];
    const google = await GoogleStub.create({
      clientId: GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE_CLIENT_SECRET,
      base: `http://127.0.0.1:${googlePort}`,
    });

    const stack = { account: { ...LIVE_OWNER } };
    const googleServer = Bun.serve({
      hostname: '127.0.0.1',
      port: googlePort,
      fetch: (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/o/oauth2/v2/auth') {
          // The browser arrives; the person is signed in already and agrees, so Google sends it straight back.
          return new Response(null, {
            status: 302,
            headers: { location: google.approve(url, stack.account).toString() },
          });
        }
        return google.fetch(request);
      },
    });
    cleanup.unshift(() => googleServer.stop(true));

    const base = `http://127.0.0.1:${port}`;
    const config = loadConfig(
      oauthEnv({ STORE_DIR: join(dir, 'store'), PORT: String(port), PUBLIC_BASE_URL: base, ...options.env }),
    );
    if (config.oauth === null) throw new Error('the live stack needs an OAuth mode');
    const store = await DirectoryObjectStore.open(config.storeDir);
    const oauthStore = OAuthStore.open(config.oauth.stateDir);
    const logs: string[] = [];
    // No `fetch` is passed: the server reaches the stand-in over the network, as it reaches Google.
    const authenticator = await createOAuthAuthenticator({
      config,
      store: oauthStore,
      endpoints: google.endpoints,
      log: (message) => logs.push(message),
    });
    const upkeep = startMaintenance(() => authenticator.maintain(), { log: (message) => logs.push(message) });
    cleanup.unshift(() => upkeep.stop());
    const server: RunningServer = listen({ config, store, authenticator, log: (message) => logs.push(message) });
    cleanup.unshift(() => server.stop());

    return Object.assign(stack, {
      base,
      resource: config.oauth.resource,
      google,
      logs,
      authenticator,
      oauthStore,
      stop: async () => {
        for (const step of cleanup) await step();
      },
    });
  } catch (error) {
    for (const step of cleanup) await step();
    throw error;
  }
}

/**
 * One request over the network, never followed: the caller decides where a redirect goes. The browser's cookies go only
 * to the server they came from, as a browser's would, so the stand-in Google never sees the consent cookie.
 */
export async function hop(
  stack: LiveStack,
  browser: Browser,
  url: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (new URL(url).origin === stack.base) {
    for (const [name, value] of Object.entries(browser.header())) headers.set(name, value);
  }
  const response = await fetch(url, { ...init, headers, redirect: 'manual' });
  if (new URL(url).origin === stack.base) browser.remember(response);
  return response;
}

/**
 * A person at a browser, from the connector's authorization address to the redirect back to the connector: the
 * consent page, the approval, Google, and the return. Returns the address the connector would be sent to, and the
 * page the person saw first.
 */
export async function approveInBrowser(
  stack: LiveStack,
  authorizeUrl: string,
  options: { browser?: Browser; decision?: 'approve' | 'deny' } = {},
): Promise<{ location: URL | null; page: string; last: Response; browser: Browser }> {
  const browser = options.browser ?? new Browser();
  const consent = await hop(stack, browser, authorizeUrl);
  const page = await consent.text();
  const handle = /name="handle" value="([^"]+)"/.exec(page)?.[1];
  if (consent.status !== 200 || handle === undefined) return { location: null, page, last: consent, browser };

  const decided = await hop(stack, browser, `${stack.base}/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: stack.base },
    body: new URLSearchParams({ handle, decision: options.decision ?? 'approve' }).toString(),
  });
  let current = decided;
  // Through Google and back, then out to the connector: each step is one redirect over the network.
  for (let step = 0; step < 6; step += 1) {
    const next = current.headers.get('location');
    if (current.status < 300 || current.status > 399 || next === null) break;
    const target = new URL(next, stack.base);
    if (target.origin !== stack.base && !target.href.startsWith(stack.google.endpoints.authorizeUrl)) {
      return { location: target, page, last: current, browser };
    }
    current = await hop(stack, browser, target);
  }
  return { location: null, page, last: current, browser };
}
