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
  type ConsentDescription,
  OAuthAuthorizationServer,
} from '@cloudflare/workers-oauth-provider';
import { AccountDeletionRepository, AccountsRepository } from '@zmcp/core';
import { encodeBase64url } from './base64url';
import { handleConnect } from './connect';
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
    this.oauth = new OAuthAuthorizationServer<Env>({
      issuer: env.ISSUER,
      resources: [MCP_RESOURCE],
      scopesSupported: SCOPES,
      clientRegistrationEndpoint: '/oauth/register',
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/health') return Response.json({ ok: true });
    if (pathname === '/authorize') return this.handleAuthorize(request);
    if (pathname === '/auth/google/callback') return this.handleCallback(request);
    if (pathname === '/authorize/consent') return this.handleConsent(request);
    if (pathname === '/connect' || pathname.startsWith('/connect/')) return handleConnect(request, this.env);
    return this.oauth.fetch(request, this.env, this.ctx);
  }

  /** RPC for the resource server's Service Binding; never a public route. */
  validateToken(resource: string, token: string) {
    return this.oauth.validateToken(resource, token, this.env);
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

    return Response.redirect(redirectTo, 302);
  }
}
