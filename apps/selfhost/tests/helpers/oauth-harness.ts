/**
 * A whole OAuth server, in process, behind the real request path: the real handler (Host and Origin check, routes,
 * authentication, the MCP door), the real provider library over the real file store, and a stand-in for Google. A test
 * drives it the way a connector and a browser do, one HTTP request at a time, and sees only what they would see.
 *
 * Requests are built the way a TLS-terminating reverse proxy forwards them: plain `http://` on the way in with the
 * public `Host` kept, while the server's own address is `https://mcp.example.com`.
 */

import { join } from 'node:path';
import { loadConfig } from '../../src/config';
import { createOAuthAuthenticator, type OAuthAuthenticator } from '../../src/oauth/authenticator';
import { pkceChallenge, randomToken } from '../../src/oauth/google';
import type { RateLimits } from '../../src/oauth/limits';
import { OAuthStore, type StoreLimits } from '../../src/oauth/store';
import { DirectoryObjectStore } from '../../src/object-store';
import { createHandler } from '../../src/server';
import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, oauthEnv, withTempDir } from '../helpers';
import { type ApproveOptions, GoogleStub, type StubAccount } from './google-stub';

export const HOST = 'mcp.example.com';
export const BASE = `https://${HOST}`;
export const RESOURCE = `${BASE}/mcp`;
export const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
export const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';
export const GOOGLE_CALLBACK = `${BASE}/oauth/google/callback`;
export const OWNER: StubAccount = { sub: '110169484474386276334', email: 'owner@example.com' };

let sharedStub: Promise<GoogleStub> | null = null;
/** Two 2048-bit keys are made once for the whole run; each harness starts it from a clean slate. */
export function googleStub(): Promise<GoogleStub> {
  sharedStub ??= GoogleStub.create({ clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
  return sharedStub;
}

export interface Pkce {
  verifier: string;
  challenge: string;
}

export const pkce = (): Pkce => {
  const verifier = randomToken(48);
  return { verifier, challenge: pkceChallenge(verifier) };
};

/** What a browser keeps between requests: cookies, honouring a deletion. */
export class Browser {
  readonly cookies = new Map<string, string>();

  header(): Record<string, string> {
    return this.cookies.size === 0
      ? {}
      : { cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ') };
  }

  remember(response: Response): void {
    for (const line of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = line.split(';');
      const at = pair.indexOf('=');
      if (at < 1) continue;
      const name = pair.slice(0, at).trim();
      const deleted = attributes.some((attribute) => /^\s*max-age=0\s*$/i.test(attribute)) || pair.slice(at + 1) === '';
      if (deleted) this.cookies.delete(name);
      else this.cookies.set(name, pair.slice(at + 1).trim());
    }
  }
}

export interface Registered {
  status: number;
  body: Record<string, unknown>;
  clientId: string;
}

export interface Tokens {
  status: number;
  body: Record<string, unknown>;
  access: string;
  refresh: string;
}

export type Send = (
  path: string,
  init?: Omit<RequestInit, 'headers'> & { browser?: Browser; headers?: Record<string, string> },
) => Promise<Response>;

export interface Harness {
  google: GoogleStub;
  oauthStore: OAuthStore;
  authenticator: OAuthAuthenticator;
  /** Everything the server logged. */
  logs: string[];
  /** The Zotero-free object store the MCP side uses; a test that needs a directory finds it here. */
  dir: string;
  handle(request: Request): Promise<Response>;
  /** One request, as the reverse proxy would forward it. */
  send: Send;
  json(path: string, body: unknown, headers?: Record<string, string>): Promise<Response>;
  form(
    path: string,
    fields: Record<string, string>,
    init?: { browser?: Browser; headers?: Record<string, string> },
  ): Promise<Response>;
  register(overrides?: Record<string, unknown>): Promise<Registered>;
  /** The query of an authorization request from `clientId`; an `undefined` override drops the parameter. */
  authorizeQuery(clientId: string, challenge: string, overrides?: Record<string, string | undefined>): string;
  /** Opens the consent page in `browser`; returns the page and the one-use handle in it. */
  openConsent(browser: Browser, query: string): Promise<{ response: Response; html: string; handle: string }>;
  /** Approves, goes through Google as `account`, comes back; returns the redirect to the client. */
  signIn(input: {
    clientId: string;
    pkce: Pkce;
    account?: StubAccount;
    approve?: ApproveOptions;
    state?: string;
    browser?: Browser;
    query?: Record<string, string | undefined>;
  }): Promise<{ response: Response; location: URL | null; code: string | null; browser: Browser }>;
  exchange(
    clientId: string,
    code: string,
    verifier: string,
    extra?: Record<string, string | undefined>,
  ): Promise<Tokens>;
  refresh(clientId: string, refreshToken: string, extra?: Record<string, string | undefined>): Promise<Tokens>;
  /** Registers, signs in and exchanges: a connector that is fully connected. */
  connect(overrides?: { account?: StubAccount; register?: Record<string, unknown> }): Promise<{
    clientId: string;
    tokens: Tokens;
    pkce: Pkce;
  }>;
  mcp(accessToken: string | null, method?: string): Promise<Response>;
  /** The same server started again over the same directories, as after a restart, with `env` changed. */
  restart(env?: Record<string, string | undefined>): Promise<Harness>;
}

export interface HarnessOptions {
  env?: Record<string, string | undefined>;
  rates?: RateLimits;
  storeLimits?: Partial<StoreLimits>;
  /** How long a request to the stand-in Google may take before the sign-in gives up on it. */
  googleTimeoutMs?: number;
}

async function build(dir: string, google: GoogleStub, options: HarnessOptions): Promise<Harness> {
  const config = loadConfig(oauthEnv({ STORE_DIR: join(dir, 'store'), ...options.env }));
  if (config.oauth === null) throw new Error('the harness needs an OAuth mode');
  const store = await DirectoryObjectStore.open(config.storeDir);
  const oauthStore = OAuthStore.open(config.oauth.stateDir, { limits: options.storeLimits });
  const logs: string[] = [];
  const authenticator = await createOAuthAuthenticator({
    config,
    store: oauthStore,
    endpoints: google.endpoints,
    fetch: google.fetch,
    rates: options.rates,
    googleTimeoutMs: options.googleTimeoutMs,
    log: (message) => logs.push(message),
  });
  const handle = createHandler({ config, store, authenticator, log: (message) => logs.push(message) });

  const publicHost = new URL(config.oauth.publicBaseUrl).host;
  const send: Send = async (path, init = {}) => {
    const { browser, headers, ...rest } = init;
    const host = headers?.host ?? publicHost;
    const response = await handle(
      new Request(`http://${host}${path}`, {
        ...rest,
        headers: { host: publicHost, ...browser?.header(), ...headers },
      }),
    );
    browser?.remember(response);
    return response;
  };
  const json: Harness['json'] = (path, body, headers = {}) =>
    send(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const form: Harness['form'] = (path, fields, init = {}) =>
    send(path, {
      method: 'POST',
      browser: init.browser,
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, ...init.headers },
      body: new URLSearchParams(fields).toString(),
    });

  const register: Harness['register'] = async (overrides = {}) => {
    const response = await json('/oauth/register', {
      client_name: 'Claude',
      redirect_uris: [CLAUDE_CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...overrides,
    });
    const body = (await response.json()) as Record<string, unknown>;
    return { status: response.status, body, clientId: String(body.client_id ?? '') };
  };

  const authorizeQuery: Harness['authorizeQuery'] = (clientId, challenge, overrides = {}) => {
    const params: Record<string, string | undefined> = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: CLAUDE_CALLBACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'state-from-claude',
      resource: RESOURCE,
      ...overrides,
    };
    const defined = Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined);
    return new URLSearchParams(defined).toString();
  };

  const openConsent: Harness['openConsent'] = async (browser, query) => {
    const response = await send(`/authorize?${query}`, { browser });
    const html = await response.text();
    const handle = /name="handle" value="([^"]*)"/.exec(html)?.[1] ?? '';
    return { response, html, handle };
  };

  const signIn: Harness['signIn'] = async (input) => {
    const browser = input.browser ?? new Browser();
    const query = authorizeQuery(input.clientId, input.pkce.challenge, {
      state: input.state ?? 'state-from-claude',
      ...input.query,
    });
    const { handle } = await openConsent(browser, query);
    const approved = await form('/authorize', { handle, decision: 'approve' }, { browser });
    const toGoogle = approved.headers.get('location');
    if (approved.status !== 302 || toGoogle === null) {
      return { response: approved, location: null, code: null, browser };
    }
    const back = google.approve(toGoogle, input.account ?? OWNER, input.approve);
    const response = await send(`${back.pathname}${back.search}`, { browser });
    const location = response.headers.get('location');
    const target = location === null ? null : new URL(location);
    return { response, location: target, code: target?.searchParams.get('code') ?? null, browser };
  };

  const tokenRequest = async (fields: Record<string, string | undefined>): Promise<Tokens> => {
    const defined = Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined);
    const response = await form('/oauth/token', Object.fromEntries(defined));
    const body = (await response.json()) as Record<string, unknown>;
    return {
      status: response.status,
      body,
      access: typeof body.access_token === 'string' ? body.access_token : '',
      refresh: typeof body.refresh_token === 'string' ? body.refresh_token : '',
    };
  };
  const exchange: Harness['exchange'] = (clientId, code, verifier, extra = {}) =>
    tokenRequest({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      resource: RESOURCE,
      ...extra,
    });
  const refresh: Harness['refresh'] = (clientId, refreshToken, extra = {}) =>
    tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      resource: RESOURCE,
      ...extra,
    });

  const connect: Harness['connect'] = async (overrides = {}) => {
    const { clientId } = await register(overrides.register);
    const challenge = pkce();
    const signed = await signIn({ clientId, pkce: challenge, account: overrides.account });
    if (signed.code === null) throw new Error(`the sign-in gave no code (status ${signed.response.status})`);
    return { clientId, pkce: challenge, tokens: await exchange(clientId, signed.code, challenge.verifier) };
  };

  const mcp: Harness['mcp'] = (accessToken, method = 'tools/list') =>
    send('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(accessToken === null ? {} : { authorization: `Bearer ${accessToken}` }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }),
    });

  return {
    google,
    oauthStore,
    authenticator,
    logs,
    dir,
    handle,
    send,
    json,
    form,
    register,
    authorizeQuery,
    openConsent,
    signIn,
    exchange,
    refresh,
    connect,
    mcp,
    restart: (env = {}) => build(dir, google, { ...options, env: { ...options.env, ...env } }),
  };
}

export async function withHarness<T>(run: (h: Harness) => Promise<T>, options: HarnessOptions = {}): Promise<T> {
  const google = await googleStub();
  google.reset();
  return withTempDir(async (dir) => run(await build(dir, google, options)));
}
