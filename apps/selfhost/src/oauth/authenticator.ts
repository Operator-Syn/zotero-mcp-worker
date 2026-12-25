/**
 * Google sign-in for a connector, as an `Authenticator`: OAuth 2.1 in front of `/mcp`, so claude.ai and ChatGPT can
 * connect without a static token to paste. The protocol itself is `@cloudflare/workers-oauth-provider` (the library
 * `apps/auth` runs), over the file store in `./store.ts`; this file is what the library leaves to the application:
 *
 * - **the routes**: discovery, registration, the consent page, the return from Google and the token endpoint, each
 *   behind its own request budget and body limit, because every one of them answers someone who has no credential yet;
 * - **who may sign in**: Google proves which verified email a person has (`./google.ts`), and only an address on the
 *   operator's list gets a code. The first sign-in of an address pins Google's account id for it, so an address that
 *   changes hands later cannot sign in as it; the pin guards new sign-ins only and does not revoke grants that already
 *   exist. The list is read again at every token and every refresh, so taking an address off ends its access at once;
 * - **what a client may register** (`./registration.ts`) and what the pages say (`./pages.ts`);
 * - **single use**: the library's one-time handles, codes and refresh tokens are read and then deleted, which is not
 *   atomic, so the calls that spend one (consent handles, upstream state, the pin, codes and refresh) run one at a time
 *   (`exclusive`); other library calls (beginning a consent, completing one, registration, client deletion, purging
 *   expired data) are not wrapped. This is one process; that is enough.
 *
 * Nothing here holds the Zotero key: the grants carry an email and a Google id, and the store the provider keeps is
 * hashes of tokens, encrypted grants and registered clients.
 *
 * Every request is handed to the library under this server's public address, whatever name it arrived under, so the
 * answers name the public address only and nothing depends on how the reverse proxy forwards the scheme or the host.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { type AuthDecision, type Authenticator, bearerAuthenticator } from '../auth';
import type { Config } from '../config';
import { readBounded } from '../server';
import {
  createGoogleClient,
  type Fetcher,
  type GoogleEndpoints,
  type GoogleIdentity,
  GoogleSignInError,
  pkceChallenge,
  randomToken,
} from './google';
import { type LimitName, RateLimits } from './limits';
import type { MaintenanceResult } from './maintenance';
import { consentPage, displayText, errorPage, htmlResponse } from './pages';
import { registrationProblem } from './registration';
import { type AuthRequest, loadOAuthProvider } from './runtime';
import { type OAuthStore, OAuthStoreFullError } from './store';

export const AS_METADATA_PATH = '/.well-known/oauth-authorization-server';
export const PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';
export const REGISTER_PATH = '/oauth/register';
export const AUTHORIZE_PATH = '/authorize';
export const TOKEN_PATH = '/oauth/token';
export const GOOGLE_CALLBACK_PATH = '/oauth/google/callback';

/** An access token lasts an hour; a connector renews it with its refresh token. */
export const ACCESS_TOKEN_SECONDS = 60 * 60;
/** A sign-in lasts thirty days from the day it was made, however often it is refreshed; then the person signs in again. */
export const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;
/** A registration nobody signed in with is removed after this long. */
export const UNUSED_CLIENT_SECONDS = 24 * 60 * 60;
/** What the endpoints that read a body will read: a registration, a consent form and a token request are all small. */
export const BODY_LIMIT_BYTES = 16 * 1024;

/** The status the protected-resource stand-in handler answers with once the library has accepted a token. */
const ACCEPTED = 204;
const HANDLE = /^[A-Za-z0-9_-]{16,128}$/;
/** Printable ASCII: an address with anything else in it is never on the list, whatever its case folds to. */
const PLAIN_ADDRESS = /^[\x21-\x7e]+$/;
const RETRY_BUSY_SECONDS = 60;
const PURGE_BATCH = 100;
const PURGE_ROUNDS = 20;

interface OAuthEnv {
  OAUTH_KV: OAuthStore;
}

/** What a grant carries: who signed in, and Google's id for them. Encrypted by the library, readable with the token. */
interface GrantProps {
  email: string;
  sub: string;
}

/** What the sign-in keeps between the redirect to Google and the return: the nonce and the PKCE verifier. */
interface UpstreamData {
  nonce: string;
  verifier: string;
}

function isUpstreamData(value: unknown): value is UpstreamData {
  if (typeof value !== 'object' || value === null) return false;
  const { nonce, verifier } = value as Record<string, unknown>;
  return typeof nonce === 'string' && nonce !== '' && typeof verifier === 'string' && verifier !== '';
}

export interface OAuthAuthenticator extends Authenticator {
  serve(request: Request): Promise<Response | null>;
  /** Which static credentials still work beside Google sign-in. */
  readonly accepts: { readonly staticToken: boolean };
  /** One round of upkeep: drop what has expired, and registrations that no sign-in followed. */
  maintain(): Promise<MaintenanceResult>;
}

export interface OAuthAuthenticatorDeps {
  config: Config;
  store: OAuthStore;
  /** Google's endpoints; the defaults are the real ones. */
  endpoints?: GoogleEndpoints;
  fetch?: Fetcher;
  rates?: RateLimits;
  /** How long each request to Google may take. */
  googleTimeoutMs?: number;
  log?: (message: string) => void;
}

type Kind = 'json' | 'page';

interface Route {
  methods: readonly string[];
  kind: Kind;
  handle(request: Request): Promise<Response>;
}

/** Runs tasks one at a time, in the order they were asked for, and keeps going after one fails. */
function exclusive(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** The provider library's id for a person: Google's account id, hashed, which has no `:` for the library to trip on. */
function userIdFor(sub: string): string {
  return createHash('sha256').update(sub, 'utf8').digest('base64url').slice(0, 32);
}

function sameText(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(a), digest(b));
}

const pinKey = (email: string) => `pin:${createHash('sha256').update(email, 'utf8').digest('hex')}`;

function redirect(location: string, headers?: Headers): Response {
  const out = new Headers(headers);
  out.set('Location', location);
  out.set('Cache-Control', 'no-store');
  return new Response(null, { status: 302, headers: out });
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers });
}

function page(status: number, title: string, message: string, headers?: Headers, returnTo?: string): Response {
  return htmlResponse(errorPage({ title, message, returnTo }), status, headers);
}

export async function createOAuthAuthenticator(deps: OAuthAuthenticatorDeps): Promise<OAuthAuthenticator> {
  const { config, store } = deps;
  if (config.oauth === null) throw new Error('createOAuthAuthenticator needs an OAuth configuration');
  const oauth = config.oauth;
  const log = deps.log ?? ((message: string) => console.error(message));
  const rates = deps.rates ?? new RateLimits();
  const library = await loadOAuthProvider();
  const env: OAuthEnv = { OAUTH_KV: store };
  const exclusively = exclusive();
  const allowed = new Set(oauth.allowedEmails);
  const isAllowed = (email: unknown): email is string =>
    typeof email === 'string' && PLAIN_ADDRESS.test(email) && allowed.has(email);
  const staticAuth = config.token === null ? null : bearerAuthenticator(config.token);
  const instanceHost = new URL(oauth.publicBaseUrl).host;
  /** Where the metadata for the one resource is, the way RFC 9728 forms it: the well-known prefix, then the resource's path. */
  const resourceMetadataUrl = `${oauth.publicBaseUrl}${PROTECTED_RESOURCE_METADATA_PATH}${new URL(oauth.resource).pathname}`;

  const google = createGoogleClient({
    clientId: oauth.googleClientId,
    clientSecret: oauth.googleClientSecret,
    redirectUri: `${oauth.publicBaseUrl}${GOOGLE_CALLBACK_PATH}`,
    endpoints: deps.endpoints,
    fetch: deps.fetch,
    timeoutMs: deps.googleTimeoutMs,
  });

  const server = new library.OAuthAuthorizationServer<OAuthEnv>({
    issuer: oauth.publicBaseUrl,
    resources: [oauth.resource],
    defaultResource: oauth.resource,
    clientRegistrationEndpoint: `${oauth.publicBaseUrl}${REGISTER_PATH}`,
    authorizeEndpoint: `${oauth.publicBaseUrl}${AUTHORIZE_PATH}`,
    tokenEndpoint: `${oauth.publicBaseUrl}${TOKEN_PATH}`,
    accessTokenTTL: ACCESS_TOKEN_SECONDS,
    refreshTokenTTL: REFRESH_TOKEN_SECONDS,
    // A client ID that is a web address makes the server fetch what a stranger names; registration is used instead.
    clientIdMetadataDocumentEnabled: false,
    clientRegistrationCallback: ({ clientMetadata }) => {
      const problem = registrationProblem(clientMetadata, oauth.redirectHosts);
      return problem === null ? undefined : { code: problem.code, description: problem.description, status: 400 };
    },
    tokenExchangeCallback: ({ props }) => {
      // Every code exchange and every refresh asks the list again: an address taken off it loses its tokens here.
      if (!isAllowed((props as Partial<GrantProps> | null | undefined)?.email)) {
        throw new library.OAuthError('invalid_grant', {
          description: 'This account is no longer allowed to sign in',
          internal: { category: 'allow-list', reason: 'account_removed' },
        });
      }
    },
    onError: ({ code, status, internal }) => {
      // The library's own slug for the failed check: stable, and it carries no token, code or client text.
      log(`oauth ${internal?.category ?? 'error'}: ${internal?.reason ?? code} (${status})`);
    },
  });
  const api = server.getOAuthApi(env);

  const resourceServer = new library.OAuthResourceServer<OAuthEnv, GrantProps>({
    resourceMetadata: {
      resource: oauth.resource,
      authorization_servers: [oauth.publicBaseUrl],
      bearer_methods_supported: ['header'],
      resource_name: 'Zotero library',
    },
    // Reached only for a token the library has accepted; the request path itself is `server.ts`'s to route.
    handler: { fetch: () => new Response(null, { status: ACCEPTED }) },
    validateToken: (tokenEnv) => async (resource, token) => {
      const valid = await server.validateToken<GrantProps>(resource, token, tokenEnv);
      return valid !== null && isAllowed(valid.props?.email) ? valid : null;
    },
  });

  /** What the library gets: this server's own address, whatever name the request came in under, and a bounded body. */
  function forLibrary(request: Request, body?: string): Request {
    const { pathname, search } = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.delete('content-length');
    headers.delete('transfer-encoding');
    const withBody = body !== undefined && request.method !== 'GET' && request.method !== 'HEAD';
    // Concatenated, never resolved against: a path that begins `//` must stay a path on this server.
    return new Request(`${oauth.publicBaseUrl}${pathname}${search}`, {
      method: request.method,
      headers,
      redirect: 'manual',
      ...(withBody ? { body } : {}),
    });
  }

  const context = () => ({ waitUntil: () => {}, passThroughOnException: () => {}, props: {} });

  function tooMany(kind: Kind, seconds: number): Response {
    const headers = new Headers({ 'Retry-After': String(seconds) });
    if (kind === 'json') {
      return json(
        429,
        { error: 'temporarily_unavailable', error_description: 'Too many requests; try again later' },
        Object.fromEntries(headers),
      );
    }
    return page(429, 'Too many requests', `Wait ${seconds} seconds and try again.`, headers);
  }

  function tooLarge(kind: Kind): Response {
    if (kind === 'json') {
      return json(413, {
        error: 'invalid_request',
        error_description: `The request is larger than ${BODY_LIMIT_BYTES} bytes`,
      });
    }
    return page(413, 'That request is too large', 'Go back to the app and start again.');
  }

  function busy(kind: Kind): Response {
    const retry = String(RETRY_BUSY_SECONDS);
    if (kind === 'json') {
      return json(
        503,
        { error: 'temporarily_unavailable', error_description: 'The server cannot take this request right now' },
        { 'Retry-After': retry },
      );
    }
    return page(503, 'The server is busy', 'Try again in a minute.', new Headers({ 'Retry-After': retry }));
  }

  /** What a throw from the library or the store becomes: a full store is told apart, everything else is named by type. */
  function failed(error: unknown, kind: Kind): Response {
    if (error instanceof OAuthStoreFullError) {
      log(`oauth: ${error.message}`);
      return busy(kind);
    }
    log(`oauth request failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    if (kind === 'json') {
      return json(500, { error: 'server_error', error_description: 'The server could not complete the request' });
    }
    return page(500, 'Something went wrong', 'The server could not complete the request. Try again.');
  }

  /** A request the library refused: back to the app when it vouches for the address, otherwise a page and nowhere. */
  function authorizationRefusal(error: unknown): Response {
    if (error instanceof library.AuthorizationError) {
      if (error.redirectTo !== undefined) return redirect(error.redirectTo);
      return page(
        400,
        'This request cannot be completed',
        `${displayText(error.description)}. Go back to the app and start again.`,
      );
    }
    throw error;
  }

  async function consent(request: Request): Promise<Response> {
    const wait = rates.take('authorize');
    if (wait !== null) return tooMany('page', wait);
    let authRequest: AuthRequest;
    try {
      authRequest = await api.parseAuthRequest(forLibrary(request));
    } catch (error) {
      return authorizationRefusal(error);
    }
    // OAuth 2.1 and the MCP specification ask PKCE of every client; the library asks it only of those with no secret.
    if (authRequest.codeChallenge === undefined || authRequest.codeChallengeMethod !== 'S256') {
      return redirect(
        library.authorizationErrorRedirect(authRequest, 'invalid_request', 'PKCE with the S256 method is required'),
      );
    }
    const described = await api.describeConsent(authRequest);
    const { handle, headers } = await api.beginConsent(authRequest);
    return htmlResponse(
      consentPage({
        clientName: described.clientName,
        redirectHost: described.redirectHost,
        redirectIsLoopback: described.redirectIsLoopback,
        handle,
        instanceHost,
        writesEnabled: config.writeEnabled,
      }),
      200,
      headers,
    );
  }

  async function decide(request: Request): Promise<Response> {
    const wait = rates.take('authorize');
    if (wait !== null) return tooMany('page', wait);
    const text = await readBounded(request, BODY_LIMIT_BYTES);
    if (text === null) return tooLarge('page');
    const stale = () =>
      page(
        400,
        'This page expired',
        'It was already used, or it came from another browser. Go back to the app and start again.',
      );
    if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/x-www-form-urlencoded')) {
      return stale();
    }
    // Nothing is read from the form but the handle the provider issued and the choice: where the access goes was fixed
    // when the page was made, and the form cannot change it.
    const form = new URLSearchParams(text);
    const handle = form.get('handle') ?? '';
    const decision = form.get('decision');
    if (!HANDLE.test(handle) || (decision !== 'approve' && decision !== 'deny')) return stale();

    const forward = forLibrary(request, text);
    try {
      if (decision === 'deny') {
        const denied = await exclusively(() =>
          api.denyConsent(forward, handle, { description: 'The request was declined' }),
        );
        return redirect(denied.redirectTo, denied.headers);
      }
      const approved = await exclusively(() => api.approveConsent(forward, handle));
      const nonce = randomToken();
      const verifier = randomToken(48);
      const upstream = await api.beginUpstream(approved.request, {
        data: { nonce, verifier } satisfies UpstreamData,
        headers: approved.headers,
      });
      return redirect(
        google.authorizeUrl({ state: upstream.state, nonce, codeChallenge: pkceChallenge(verifier) }),
        upstream.headers,
      );
    } catch (error) {
      return authorizationRefusal(error);
    }
  }

  /** True when this address was first signed in by a different Google account. Records the first one. */
  function heldByAnotherAccount(identity: GoogleIdentity): Promise<boolean> {
    return exclusively(async () => {
      const key = pinKey(identity.email);
      const pinned = await store.get(key);
      if (typeof pinned !== 'string') {
        await store.put(key, identity.sub);
        return false;
      }
      return !sameText(pinned, identity.sub);
    });
  }

  async function googleCallback(request: Request): Promise<Response> {
    const wait = rates.take('callback');
    if (wait !== null) return tooMany('page', wait);
    let resumed: Awaited<ReturnType<typeof api.finishUpstream<UpstreamData>>>;
    try {
      resumed = await exclusively(() => api.finishUpstream<UpstreamData>(forLibrary(request)));
    } catch (error) {
      return authorizationRefusal(error);
    }
    const way = library.authorizationErrorRedirect(resumed.request, 'access_denied', 'The sign-in was not completed');
    const refuse = (status: number, title: string, message: string) =>
      page(status, title, message, resumed.headers, way);

    const params = new URL(request.url).searchParams;
    if (params.has('error')) {
      log('oauth sign-in refused: Google reported an error');
      return redirect(way, resumed.headers);
    }
    const code = params.get('code');
    if (code === null || code === '' || !isUpstreamData(resumed.data)) {
      log('oauth sign-in refused: no code from Google');
      return refuse(
        400,
        'The sign-in did not complete',
        'Google did not send what was needed. Go back to the app and try again.',
      );
    }

    let identity: GoogleIdentity;
    try {
      identity = await google.completeSignIn({ code, codeVerifier: resumed.data.verifier, nonce: resumed.data.nonce });
    } catch (error) {
      if (!(error instanceof GoogleSignInError)) throw error;
      // The reason is one word (`bad_token`, `exchange_failed`...): it names what failed and nothing Google said.
      log(`oauth sign-in refused: ${error.reason}`);
      return refuse(
        400,
        'The sign-in did not complete',
        'Google’s answer could not be verified, so no access was given. Go back to the app and try again.',
      );
    }
    if (!isAllowed(identity.email)) {
      log('oauth sign-in refused: the account is not on the allow-list');
      return refuse(
        403,
        'This Google account is not allowed',
        `${displayText(identity.email)} is not on the list of accounts that may use this server. Sign in with an account that is, or ask the owner to add this one.`,
      );
    }
    if (await heldByAnotherAccount(identity)) {
      log('oauth sign-in refused: the address is held by another Google account than the one first signed in');
      return refuse(
        403,
        'This Google account is not allowed',
        'That address is on the list, but it belongs to a different Google account than the one first used here. If you have changed Google accounts on purpose, the guide says how to reset it.',
      );
    }

    const props: GrantProps = { email: identity.email, sub: identity.sub };
    const { redirectTo } = await api.completeAuthorization({
      request: resumed.request,
      userId: userIdFor(identity.sub),
      metadata: {},
      scope: resumed.request.scope,
      props,
    });
    log('oauth sign-in accepted');
    return redirect(redirectTo, resumed.headers);
  }

  async function withBody(
    request: Request,
    kind: Kind,
    budget: LimitName,
    run: (forwarded: Request) => Promise<Response>,
  ) {
    const wait = rates.take(budget);
    if (wait !== null) return tooMany(kind, wait);
    const text = await readBounded(request, BODY_LIMIT_BYTES);
    if (text === null) return tooLarge(kind);
    return run(forLibrary(request, text));
  }

  const routes = new Map<string, Route>([
    [
      AS_METADATA_PATH,
      {
        methods: ['GET', 'HEAD'],
        kind: 'json',
        handle: (request) => server.fetch(forLibrary(request), env, context()),
      },
    ],
    [
      REGISTER_PATH,
      {
        methods: ['POST'],
        kind: 'json',
        handle: (request) =>
          withBody(request, 'json', 'register', (forwarded) => server.fetch(forwarded, env, context())),
      },
    ],
    [
      TOKEN_PATH,
      {
        methods: ['POST'],
        kind: 'json',
        handle: (request) =>
          withBody(request, 'json', 'token', (forwarded) => exclusively(() => server.fetch(forwarded, env, context()))),
      },
    ],
    [
      AUTHORIZE_PATH,
      {
        methods: ['GET', 'POST'],
        kind: 'page',
        handle: (request) => (request.method === 'GET' ? consent(request) : decide(request)),
      },
    ],
    [GOOGLE_CALLBACK_PATH, { methods: ['GET'], kind: 'page', handle: googleCallback }],
  ]);

  async function serve(request: Request): Promise<Response | null> {
    const { pathname } = new URL(request.url);
    if (pathname === PROTECTED_RESOURCE_METADATA_PATH || pathname.startsWith(`${PROTECTED_RESOURCE_METADATA_PATH}/`)) {
      try {
        // The library answers at the address RFC 9728 gives the resource (`…/oauth-protected-resource/mcp`). The bare
        // path is answered with the same document: OpenAI's guide names it, and a client with no challenge to follow
        // may try it first. This server has one resource, so there is no other document it could mean.
        const asked =
          pathname === PROTECTED_RESOURCE_METADATA_PATH ? new Request(resourceMetadataUrl, request) : request;
        return await resourceServer.fetch(forLibrary(asked), env, context());
      } catch (error) {
        return failed(error, 'json');
      }
    }
    const route = routes.get(pathname);
    if (route === undefined) {
      // A discovery path that is not served says nothing, so a client can go on to the next one it knows.
      return pathname === '/.well-known' || pathname.startsWith('/.well-known/')
        ? new Response(null, { status: 404 })
        : null;
    }
    if (!route.methods.includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: route.methods.join(', ') } });
    }
    try {
      return await route.handle(request);
    } catch (error) {
      return failed(error, route.kind);
    }
  }

  /** The fallback when the library gives no challenge: still names where to start, so a connector can begin sign-in. */
  const fallbackChallenge = `Bearer realm="OAuth", resource_metadata="${resourceMetadataUrl}"`;

  async function authenticate(request: Request): Promise<AuthDecision> {
    if (staticAuth !== null) {
      const decision = await staticAuth.authenticate(request);
      if (decision.allowed) return decision;
    }
    // The library judges every credential against the one resource this server has, whatever path was asked for, so
    // the answer for `/` is the answer for `/mcp` and nothing is learned about which paths exist.
    const authorization = request.headers.get('authorization');
    const probe = new Request(oauth.resource, {
      method: 'POST',
      headers: authorization === null ? {} : { authorization },
    });
    const answer = await resourceServer.fetch(probe, env, context());
    if (answer.status === ACCEPTED) return { allowed: true };
    return { allowed: false, challenge: answer.headers.get('www-authenticate') ?? fallbackChallenge };
  }

  /** The ids of the clients that have a grant, which is what makes a registration one somebody used. */
  async function clientsWithGrants(): Promise<Set<string>> {
    const users = new Set<string>();
    let cursor: string | undefined;
    do {
      const listed = await store.list({ prefix: 'grant:', limit: 1000, cursor });
      for (const key of listed.keys) {
        const user = key.name.split(':')[1];
        if (user !== undefined && user !== '') users.add(user);
      }
      cursor = listed.list_complete ? undefined : listed.cursor;
    } while (cursor !== undefined);

    const clients = new Set<string>();
    for (const user of users) {
      let after: string | undefined;
      do {
        const grants = await api.listUserGrants(user, { limit: 1000, cursor: after });
        for (const grant of grants.items) clients.add(grant.clientId);
        after = grants.cursor;
      } while (after !== undefined);
    }
    return clients;
  }

  async function maintain(): Promise<MaintenanceResult> {
    const oldest = Math.floor(Date.now() / 1000) - UNUSED_CLIENT_SECONDS;
    const used = await clientsWithGrants();
    let unusedClients = 0;
    let cursor: string | undefined;
    do {
      const listed = await api.listClients({ limit: 100, cursor });
      for (const client of listed.items) {
        if (used.has(client.clientId) || (client.registrationDate ?? 0) > oldest) continue;
        await api.deleteClient(client.clientId);
        unusedClients += 1;
      }
      cursor = listed.cursor;
    } while (cursor !== undefined);

    // The library's own sweep for what a client's removal or a failed revocation left behind.
    let purged = 0;
    let after: string | undefined;
    for (let round = 0; round < PURGE_ROUNDS; round += 1) {
      const result = await api.purgeExpiredData({ batchSize: PURGE_BATCH, cursor: after });
      purged += result.grantsPurged + result.tokensPurged;
      if (result.done) break;
      after = result.cursor;
    }
    return { expired: store.sweepExpired() + purged, unusedClients };
  }

  return { authenticate, serve, accepts: { staticToken: staticAuth !== null }, maintain };
}
