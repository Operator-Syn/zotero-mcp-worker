/**
 * The Eisora authorization server.
 *
 * This Worker owns the interactive authorization flow — parse the MCP client's
 * request, send the user to Google, verify the callback, record the account, ask
 * for consent, and only then issue a code. Discovery, dynamic client
 * registration, the token endpoint and revocation are the provider's.
 *
 * The Connect surface (`./connect.ts`) signs a person in with Google and gives
 * the browser an opaque session id stored in `OAUTH_KV`. This Worker never
 * reads, receives, encrypts or decrypts a Zotero key: the MCP Worker owns the
 * key endpoints and asks `validateConnectSession` over the Service Binding which
 * account a cookie names. The MCP Worker never reads Google credentials.
 *
 * The only thing the two share is D1 for the account row this Worker writes, and
 * `OAUTH_KV` for the Connect session this Worker creates and validates.
 *
 * The state carried through Google is an HMAC-signed, ten-minute value bound to
 * the exact authorization request and to a nonce that the ID token must echo.
 * A callback whose state does not verify is refused; it never degrades into an
 * anonymous sign-in.
 */

import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  AuthorizationError,
  type AuthRequest,
  type ClientRegistrationCallbackResult,
  type ConsentDescription,
  OAuthAuthorizationServer,
  type OAuthAuthorizationServerOptions,
  OAuthError,
  type TokenExchangeCallbackOptions,
} from '@cloudflare/workers-oauth-provider';
import { AccountDeletionRepository, AccountsRepository } from '@zmcp/core';
import { encodeBase64url } from './base64url';
import { handleConnect, rateLimitClientKey, rateLimitExceeded } from './connect';
import { consentContentSecurityPolicy, renderConsentPage } from './consent';
import { exchangeGoogleCode, GOOGLE_ISSUER, GoogleAuthError, googleAuthorizeUrl, verifyGoogleIdToken } from './google';
import { MCP_RESOURCE } from './resource';
import {
  clearAccountPending,
  connectSessionAccountId,
  endAccountSessions,
  endConnectSession,
  type SessionStores,
} from './session';
import { signValue, verifyValue } from './state';
import { sendWelcome } from './welcome';

const SCOPES = ['zotero.read', 'zotero.write', 'offline_access'];
const STATE_TTL_SECONDS = 10 * 60;
const CONSENT_TTL_SECONDS = 10 * 60;
const CONSENT_PREFIX = 'consent:';
const CONSENT_ID = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * Dynamic client registration caps (issue #375). The provider already refuses a body over 1 MiB;
 * this Worker refuses one over `MAX_DCR_BODY_BYTES` before parsing it, and the registration
 * callback refuses metadata whose serialized form is over `MAX_CLIENT_METADATA_BYTES` or whose
 * individual fields are oversized, so no single anonymous request can plant a large KV record.
 */
const MAX_DCR_BODY_BYTES = 8 * 1024;
const MAX_CLIENT_METADATA_BYTES = 4096;
const MAX_CLIENT_NAME_LENGTH = 200;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_CLIENT_URI_LENGTH = 512;
const MAX_CONTACTS = 5;
const MAX_CONTACT_LENGTH = 320;
const CLIENT_URI_FIELDS = ['logo_uri', 'client_uri', 'policy_uri', 'tos_uri', 'jwks_uri'] as const;

/**
 * The account row's durable revocation truth for OAuth token use (issue #390): a scheduled-for-deletion
 * (pending) account, or one whose row is already purged, may not validate a token, exchange a code or
 * refresh one. The D1 row is the authority so an in-flight exchange that writes a grant back after
 * `revokeAccountGrants` cannot resurrect access.
 */
const ACCOUNT_DELETION_STATE_SQL = 'SELECT deletion_requested_at FROM accounts WHERE id = ?';

/**
 * True when the account behind a provider `userId` is scheduled for deletion or no longer exists.
 * A userId that is not a numeric account id is refused too: no grant can name one. A D1 failure
 * throws, which refuses the operation rather than believing the account is healthy.
 */
async function accountRevoked(db: D1Database, userId: string): Promise<boolean> {
  const accountId = Number(userId);
  if (!Number.isSafeInteger(accountId) || accountId < 1) return true;
  const row = await db
    .prepare(ACCOUNT_DELETION_STATE_SQL)
    .bind(accountId)
    .first<{ deletion_requested_at: number | null }>();
  return row === null || row.deletion_requested_at !== null;
}

function registrationRejection(description: string): ClientRegistrationCallbackResult {
  return { code: 'invalid_client_metadata', description };
}

/**
 * The DCR policy the provider calls before it stores a client (issue #375): metadata must be small
 * in total and in every field that lands in the client record. Returns nothing to allow the
 * registration, or a rejection the provider answers as `invalid_client_metadata` (`400`).
 */
function validateClientRegistration(metadata: Record<string, unknown>): ClientRegistrationCallbackResult | undefined {
  let serialized: string;
  try {
    serialized = JSON.stringify(metadata);
  } catch {
    return registrationRejection('Client metadata is not serializable');
  }
  if (new TextEncoder().encode(serialized).byteLength > MAX_CLIENT_METADATA_BYTES) {
    return registrationRejection('Client metadata is too large');
  }

  for (const field of ['client_name', ...CLIENT_URI_FIELDS] as const) {
    const value = metadata[field];
    if (typeof value !== 'string') continue;
    const limit = field === 'client_name' ? MAX_CLIENT_NAME_LENGTH : MAX_CLIENT_URI_LENGTH;
    if (value.length > limit) return registrationRejection(`${field} is too long`);
  }

  const redirectUris = metadata.redirect_uris;
  if (Array.isArray(redirectUris)) {
    if (redirectUris.length > MAX_REDIRECT_URIS) return registrationRejection('Too many redirect URIs');
    for (const uri of redirectUris) {
      if (typeof uri === 'string' && uri.length > MAX_REDIRECT_URI_LENGTH) {
        return registrationRejection('A redirect URI is too long');
      }
    }
  }

  const contacts = metadata.contacts;
  if (Array.isArray(contacts)) {
    if (contacts.length > MAX_CONTACTS) return registrationRejection('Too many contacts');
    for (const contact of contacts) {
      if (typeof contact === 'string' && contact.length > MAX_CONTACT_LENGTH) {
        return registrationRejection('A contact is too long');
      }
    }
  }

  return undefined;
}

/** True when the request body is over `maxBytes`, from its declared length or by reading a clone up to the cap. */
async function bodyOverLimit(request: Request, maxBytes: number): Promise<boolean> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length)) return length > maxBytes;
  }
  if (request.body === null) return false;
  const reader = request.clone().body?.getReader();
  if (reader === undefined) return false;
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      total += value.byteLength;
      if (total > maxBytes) return true;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function oauthErrorResponse(status: number, code: string, description: string, retryAfter?: string): Response {
  return new Response(JSON.stringify({ error: code, error_description: description }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
    },
  });
}

interface StatePayload {
  /** The authorization request, exactly as the client sent it. */
  url: string;
  /** Echoed by Google in the ID token, binding the token to this redirect. */
  nonce: string;
  exp: number;
}

interface ConsentPayload {
  /** Names `consent:<id>` in `OAUTH_KV`; the first POST consumes it, so a value is good for one decision. */
  id: string;
  url: string;
  accountId: number;
  email: string;
  exp: number;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function randomNonce(): string {
  return encodeBase64url(crypto.getRandomValues(new Uint8Array(16)));
}

function textResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function methodNotAllowed(allow: string): Response {
  return new Response('Method not allowed', {
    status: 405,
    headers: { allow, 'content-type': 'text/plain; charset=utf-8' },
  });
}

/** A redirect back to the client only after its redirect URI was validated. */
function authorizationErrorResponse(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
    return textResponse(400, error.description);
  }
  throw error;
}

function denyRedirect(authRequest: AuthRequest, description: string): Response {
  const url = new URL(authRequest.redirectUri);
  url.searchParams.set('error', 'access_denied');
  url.searchParams.set('error_description', description);
  if (authRequest.state) url.searchParams.set('state', authRequest.state);
  if (authRequest.issuer) url.searchParams.set('iss', authRequest.issuer);
  return Response.redirect(url.toString(), 302);
}

export default class AuthWorker extends WorkerEntrypoint<Env> {
  private readonly oauth: OAuthAuthorizationServer<Env>;

  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, env);
    this.oauth = new OAuthAuthorizationServer<Env>(this.oauthOptions());
  }

  /** The provider options shared by every instance; per-request callbacks are layered on top. */
  private oauthOptions(
    overrides: Partial<OAuthAuthorizationServerOptions<Env>> = {},
  ): OAuthAuthorizationServerOptions<Env> {
    return {
      issuer: this.env.ISSUER,
      resources: [MCP_RESOURCE],
      scopesSupported: SCOPES,
      clientRegistrationEndpoint: '/oauth/register',
      clientRegistrationCallback: ({ clientMetadata }) => validateClientRegistration(clientMetadata),
      ...overrides,
    };
  }

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/health') return Response.json({ ok: true });
    if (pathname === '/authorize') return this.handleAuthorize(request);
    if (pathname === '/auth/google/callback') return this.handleCallback(request);
    if (pathname === '/authorize/consent') return this.handleConsent(request);
    if (pathname === '/connect' || pathname.startsWith('/connect/')) return handleConnect(request, this.env);
    if (pathname === '/oauth/register') return this.handleRegister(request);
    return this.handleProvider(request);
  }

  /** RPC for the resource server's Service Binding; never a public route. */
  async validateToken(resource: string, token: string) {
    const validated = await this.oauth.validateToken(resource, token, this.env);
    if (validated === null) return null;
    // Revocation is authoritative on use (issue #390): a token whose grant an in-flight exchange wrote
    // back after deletion started must not authenticate once the account is pending or purged.
    return (await accountRevoked(this.env.DB, validated.userId)) ? null : validated;
  }

  /**
   * Dynamic client registration, bounded before the provider parses the body and sized by the
   * registration callback (issue #375). Both refusals happen before any KV write.
   */
  private async handleRegister(request: Request): Promise<Response> {
    if (request.method === 'POST') {
      if (
        await rateLimitExceeded([
          { limiter: this.env.AUTH_REGISTER_RATE_LIMIT, key: rateLimitClientKey(request) },
          { limiter: this.env.AUTH_ABUSE_RATE_LIMIT, key: 'register:backstop' },
        ])
      ) {
        return oauthErrorResponse(
          429,
          'temporarily_unavailable',
          'Too many registration attempts. Try again in a minute.',
          '60',
        );
      }
      if (await bodyOverLimit(request, MAX_DCR_BODY_BYTES)) {
        return oauthErrorResponse(413, 'invalid_request', 'Request payload too large, must be under 8 KiB');
      }
    }
    return this.oauth.fetch(request, this.env, this.ctx);
  }

  /**
   * The provider-owned endpoints (token, revocation, discovery, registration). A fresh server carries a
   * per-request token-exchange callback that refuses a pending or purged account (issue #390), and the
   * response is re-checked: if deletion started while the exchange was in flight, any grant or token
   * the provider just wrote is revoked again and the answer becomes `invalid_grant`.
   */
  private async handleProvider(request: Request): Promise<Response> {
    let touchedUserId: string | null = null;
    const oauth = new OAuthAuthorizationServer<Env>(
      this.oauthOptions({
        tokenExchangeCallback: async (options: TokenExchangeCallbackOptions<Env>) => {
          touchedUserId = options.userId;
          if (await accountRevoked(this.env.DB, options.userId)) {
            throw new OAuthError('invalid_grant', { description: 'This account is scheduled for deletion.' });
          }
        },
      }),
    );
    const response = await oauth.fetch(request, this.env, this.ctx);
    if (response.ok && touchedUserId !== null && (await accountRevoked(this.env.DB, touchedUserId))) {
      const accountId = Number(touchedUserId);
      if (Number.isSafeInteger(accountId) && accountId > 0) {
        try {
          await this.revokeGrantsFor(accountId);
        } catch (error) {
          console.error('oauth: could not revoke grants after an in-flight exchange on a deleted account', error);
        }
      }
      await response.body?.cancel().catch(() => undefined);
      return oauthErrorResponse(400, 'invalid_grant', 'This account is scheduled for deletion.');
    }
    return response;
  }

  /**
   * RPC for the MCP Worker's Connect routes; never a public route. The cookie
   * carries this opaque id, and only this Worker's KV knows the account. A
   * missing or expired record is `null`, which the caller must treat as `401`. When neither KV nor D1 can answer this
   * throws, and the caller must treat that as "try again" (`503`), never as a sign-out.
   */
  async validateConnectSession(sessionId: string): Promise<{ accountId: number } | null> {
    const accountId = await connectSessionAccountId(this.sessionStores, sessionId);
    return accountId === null ? null : { accountId };
  }

  /**
   * RPC for the MCP Worker's sign-out; never a public route. Deletes the session record so the id stops naming an
   * account now, not when its idle window or its year lapses. An unknown or malformed id is not an error.
   */
  async endConnectSession(sessionId: string): Promise<void> {
    await endConnectSession(this.sessionStores, sessionId);
  }

  /**
   * RPC for the MCP Worker's account deletion request and purge (issue #324): list the account's OAuth grants and
   * revoke each through the provider, so no connected agent keeps a bearer. Pages until the provider's cursor is
   * exhausted; a failure throws and the caller leaves the account due for the next sweep.
   */
  async revokeAccountGrants(accountId: number): Promise<number> {
    return this.revokeGrantsFor(accountId);
  }

  /** List and revoke every provider grant for `String(accountId)`, paging until the cursor is exhausted. */
  private async revokeGrantsFor(accountId: number): Promise<number> {
    const api = this.oauth.getOAuthApi(this.env);
    const userId = String(accountId);
    let revoked = 0;
    let cursor: string | undefined;
    for (;;) {
      const page = await api.listUserGrants(userId, { limit: 100, ...(cursor === undefined ? {} : { cursor }) });
      for (const grant of page.items) {
        await api.revokeGrant(grant.id, userId);
        revoked += 1;
      }
      if (page.cursor === undefined) break;
      cursor = page.cursor;
    }
    return revoked;
  }

  /** RPC for the MCP Worker: end every Connect session for the account in D1 and KV, leaving the pending marker. */
  async endAccountSessions(accountId: number): Promise<void> {
    await endAccountSessions(this.sessionStores, accountId);
  }

  /** RPC for the MCP Worker: clear the pending KV marker after a cancel or a finished purge. */
  async clearAccountPending(accountId: number): Promise<void> {
    await clearAccountPending(this.sessionStores, accountId);
  }

  /** KV first, D1 when KV refuses; a Connect session lives in both (issue #79). */
  private get sessionStores(): SessionStores {
    return { kv: this.env.OAUTH_KV, db: this.env.DB };
  }

  private get stateSecret(): string {
    if (!this.env.GOOGLE_CLIENT_SECRET) throw new Error('GOOGLE_CLIENT_SECRET is not configured');
    return this.env.GOOGLE_CLIENT_SECRET;
  }

  private googleCallbackUri(): string {
    return new URL('/auth/google/callback', this.env.ISSUER).toString();
  }

  private async handleAuthorize(request: Request): Promise<Response> {
    if (request.method !== 'GET') return methodNotAllowed('GET');

    try {
      // The provider validates client, redirect URI, response type and S256 PKCE.
      await this.oauth.getOAuthApi(this.env).parseAuthRequest(request);
    } catch (error) {
      return authorizationErrorResponse(error);
    }

    const nonce = randomNonce();
    const state = await signValue(this.stateSecret, 'state', {
      url: request.url,
      nonce,
      exp: nowSeconds() + STATE_TTL_SECONDS,
    } satisfies StatePayload);

    return Response.redirect(
      googleAuthorizeUrl({
        clientId: this.env.GOOGLE_CLIENT_ID,
        redirectUri: this.googleCallbackUri(),
        state,
        nonce,
      }),
      302,
    );
  }

  private async handleCallback(request: Request): Promise<Response> {
    if (request.method !== 'GET') return methodNotAllowed('GET');

    const url = new URL(request.url);
    const stateParam = url.searchParams.get('state');
    if (!stateParam) return textResponse(400, 'The sign-in callback carried no state. Start again.');

    const state = await verifyValue<StatePayload>(this.stateSecret, 'state', stateParam);
    if (state === null || typeof state.url !== 'string' || typeof state.nonce !== 'string') {
      return textResponse(400, 'This sign-in could not be verified. Start again.');
    }

    const api = this.oauth.getOAuthApi(this.env);
    let authRequest: AuthRequest;
    try {
      authRequest = await api.parseAuthRequest(new Request(state.url));
    } catch (error) {
      return authorizationErrorResponse(error);
    }

    if (url.searchParams.has('error')) return denyRedirect(authRequest, 'Sign-in was cancelled.');

    const code = url.searchParams.get('code');
    if (!code) return textResponse(400, 'The sign-in callback carried no code. Start again.');

    let identity: { subject: string; email: string };
    try {
      const idToken = await exchangeGoogleCode({
        code,
        clientId: this.env.GOOGLE_CLIENT_ID,
        clientSecret: this.env.GOOGLE_CLIENT_SECRET,
        redirectUri: this.googleCallbackUri(),
      });
      identity = await verifyGoogleIdToken({
        idToken,
        clientId: this.env.GOOGLE_CLIENT_ID,
        nonce: state.nonce,
      });
    } catch (error) {
      if (error instanceof GoogleAuthError) return textResponse(400, error.message);
      throw error;
    }

    const account = await new AccountsRepository(this.env.DB).upsertAccount({
      authIssuer: GOOGLE_ISSUER,
      authSubject: identity.subject,
      email: identity.email,
    });
    // A pending-deletion account may sign in, but cannot start or complete a new OAuth grant inside the grace
    // period (issue #324). The refusal is the ordinary access_denied redirect back to the client.
    if (account.deletionRequestedAt !== null) {
      return denyRedirect(authRequest, 'This account is scheduled for deletion.');
    }
    // The first sign-in of an account sends the welcome; a returning one answers `duplicate` (issue #249).
    await sendWelcome(this.env, account, account.email ?? identity.email);

    const consentId = encodeBase64url(crypto.getRandomValues(new Uint8Array(24)));
    await this.env.OAUTH_KV.put(`${CONSENT_PREFIX}${consentId}`, '1', { expirationTtl: CONSENT_TTL_SECONDS });
    const pending = await signValue(this.stateSecret, 'consent', {
      id: consentId,
      url: state.url,
      accountId: account.id,
      email: account.email ?? identity.email,
      exp: nowSeconds() + CONSENT_TTL_SECONDS,
    } satisfies ConsentPayload);

    let details: ConsentDescription;
    try {
      details = await api.describeConsent(authRequest);
    } catch (error) {
      return authorizationErrorResponse(error);
    }

    return new Response(
      renderConsentPage({
        clientName: details.clientName,
        redirectHost: details.redirectHost,
        email: account.email ?? identity.email,
        scopes: details.scope,
        pending,
      }),
      {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': consentContentSecurityPolicy(authRequest.redirectUri),
          'x-frame-options': 'DENY',
          'referrer-policy': 'no-referrer',
        },
      },
    );
  }

  private async handleConsent(request: Request): Promise<Response> {
    if (request.method !== 'POST') return methodNotAllowed('POST');

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return textResponse(400, 'The consent form could not be read. Start again.');
    }

    const pendingValue = form.get('pending');
    if (typeof pendingValue !== 'string') return textResponse(400, 'The consent form is incomplete. Start again.');

    const pending = await verifyValue<ConsentPayload>(this.stateSecret, 'consent', pendingValue);
    if (
      pending === null ||
      typeof pending.id !== 'string' ||
      !CONSENT_ID.test(pending.id) ||
      typeof pending.url !== 'string' ||
      typeof pending.accountId !== 'number' ||
      typeof pending.email !== 'string'
    ) {
      return textResponse(400, 'This consent page expired or could not be verified. Start again.');
    }

    // One decision per page: the record is deleted before anything is judged, so a second POST of the same value (a
    // double click, a replay) finds nothing and issues no code. KV is not atomic, so two simultaneous POSTs can both
    // read it; that window is narrowed here, not closed (`AGENTS.md`).
    const consentKey = `${CONSENT_PREFIX}${pending.id}`;
    const open = await this.env.OAUTH_KV.get(consentKey);
    await this.env.OAUTH_KV.delete(consentKey);
    if (open === null) return textResponse(400, 'This consent page was already used or has expired. Start again.');

    const api = this.oauth.getOAuthApi(this.env);
    let authRequest: AuthRequest;
    try {
      authRequest = await api.parseAuthRequest(new Request(pending.url));
    } catch (error) {
      return authorizationErrorResponse(error);
    }

    const state = await new AccountDeletionRepository(this.env.DB).state(pending.accountId);
    if (state !== null) return denyRedirect(authRequest, 'This account is scheduled for deletion.');

    if (form.get('decision') !== 'approve') return denyRedirect(authRequest, 'The user declined.');

    let redirectTo: string;
    try {
      ({ redirectTo } = await api.completeAuthorization({
        request: authRequest,
        userId: String(pending.accountId),
        metadata: { email: pending.email },
        scope: authRequest.scope,
        props: { accountId: pending.accountId, email: pending.email, authIssuer: GOOGLE_ISSUER },
      }));
    } catch (error) {
      return authorizationErrorResponse(error);
    }

    // Deletion may have started (or the account been purged) while the grant was being written. It is
    // authoritative: revoke what was just created and answer with the ordinary refusal instead of the
    // code (issue #390).
    if (await accountRevoked(this.env.DB, String(pending.accountId))) {
      try {
        await this.revokeGrantsFor(pending.accountId);
      } catch (error) {
        console.error('oauth: could not revoke grants issued concurrently with a deletion request', error);
      }
      return denyRedirect(authRequest, 'This account is scheduled for deletion.');
    }

    return Response.redirect(redirectTo, 302);
  }
}
