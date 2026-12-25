/**
 * A stand-in for Google's sign-in, behaving as Google does where this server depends on it: an authorization request
 * that must carry a client, a redirect address, a state, a nonce and an S256 code challenge; a code that works once,
 * for the client it was issued to, with its secret and the PKCE verifier; an ID token signed RS256 with a key published
 * at a JWKS address. No real credential is involved, and nothing here reaches the network.
 *
 * It is used in process (its `fetch` is handed to the code under test) and over HTTP in `tests/live/`, where it is the
 * Google the live server signs in against. Hostile variants of the ID token (a wrong key, `alg: none`, a swapped
 * payload) are produced here so a test can hand them to the server exactly as a compromised Google or a network
 * attacker would.
 */

import { createHash, createHmac, randomBytes, type webcrypto } from 'node:crypto';
import type { Fetcher, GoogleEndpoints } from '../../src/oauth/google';

type JsonWebKey = webcrypto.JsonWebKey;

/** A request from what `fetch` is given: a web address as text, or a request already. */
export const asRequest = (input: string | Request, init?: RequestInit): Request =>
  typeof input === 'string' ? new Request(input, init) : input;

export const STUB_ISSUER = 'https://accounts.google.com';
export const STUB_KID = 'stub-key-1';

export interface StubAccount {
  sub: string;
  email: string;
  email_verified?: boolean | string;
}

export type TokenVariant = 'valid' | 'wrong-key' | 'alg-none' | 'alg-hmac' | 'alg-rs384' | 'tampered' | 'unknown-kid';

export interface ApproveOptions {
  /** Claims to set or replace on the ID token. */
  claims?: Record<string, unknown>;
  /** Claims to leave out of the ID token. */
  omit?: string[];
  variant?: TokenVariant;
}

interface IssuedCode {
  clientId: string;
  redirectUri: string;
  nonce: string;
  codeChallenge: string;
  account: StubAccount;
  options: ApproveOptions;
  used: boolean;
}

export interface TokenFault {
  status?: number;
  body?: string;
  /** Resolve after this many milliseconds, so a client timeout can be exercised. */
  delayMs?: number;
}

const b64 = (value: string | Uint8Array): string => Buffer.from(value).toString('base64url');

export class GoogleStub {
  readonly endpoints: GoogleEndpoints;
  /** Every request the token endpoint saw, and how many times the key set was fetched. */
  readonly tokenRequests: URLSearchParams[] = [];
  jwksFetches = 0;
  /** Seconds the key set may be cached for, as the `Cache-Control` header says. */
  jwksMaxAge = 3600;
  private readonly codes = new Map<string, IssuedCode>();
  private fault: TokenFault | null = null;
  private jwksFault: { status: number } | null = null;

  private constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly signing: CryptoKeyPair,
    private readonly foreign: CryptoKeyPair,
    private readonly publicJwk: JsonWebKey,
    private readonly now: () => number,
    base: string,
  ) {
    this.endpoints = {
      authorizeUrl: `${base}/o/oauth2/v2/auth`,
      tokenUrl: `${base}/token`,
      jwksUrl: `${base}/certs`,
      issuers: [STUB_ISSUER, 'accounts.google.com'],
    };
  }

  static async create(options: {
    clientId: string;
    clientSecret: string;
    now?: () => number;
    /** Where the stub is reachable; the default is an address that exists nowhere. */
    base?: string;
  }): Promise<GoogleStub> {
    const generate = () =>
      crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['sign', 'verify'],
      ) as Promise<CryptoKeyPair>;
    const [signing, foreign] = await Promise.all([generate(), generate()]);
    const publicJwk = await crypto.subtle.exportKey('jwk', signing.publicKey);
    return new GoogleStub(
      options.clientId,
      options.clientSecret,
      signing,
      foreign,
      publicJwk,
      options.now ?? (() => Date.now()),
      options.base ?? 'https://google.stub.invalid',
    );
  }

  /** What Google does when the browser arrives at `authorizeUrl` and the person signs in as `account`. */
  approve(authorizeUrl: string | URL, account: StubAccount, options: ApproveOptions = {}): URL {
    const url = new URL(authorizeUrl);
    const params = url.searchParams;
    if (`${url.origin}${url.pathname}` !== this.endpoints.authorizeUrl)
      throw new Error('not the authorization endpoint');
    const need = (name: string): string => {
      const value = params.get(name);
      if (value === null || value === '') throw new Error(`Google would refuse this request: no ${name}`);
      return value;
    };
    if (need('client_id') !== this.clientId) throw new Error('Google would refuse this request: unknown client');
    if (need('response_type') !== 'code') throw new Error('Google would refuse this request: not a code request');
    if (!need('scope').split(' ').includes('openid'))
      throw new Error('Google would refuse this request: no openid scope');
    if (need('code_challenge_method') !== 'S256') throw new Error('this server must use S256 with Google');
    const redirectUri = need('redirect_uri');
    const state = need('state');
    const code = `stub-${randomBytes(12).toString('hex')}`;
    this.codes.set(code, {
      clientId: this.clientId,
      redirectUri,
      nonce: need('nonce'),
      codeChallenge: need('code_challenge'),
      account,
      options,
      used: false,
    });
    const back = new URL(redirectUri);
    back.searchParams.set('code', code);
    back.searchParams.set('state', state);
    return back;
  }

  /** Back to a quiet Google: no codes outstanding, no recorded requests, no faults. */
  reset(): void {
    this.codes.clear();
    this.tokenRequests.length = 0;
    this.jwksFetches = 0;
    this.jwksMaxAge = 3600;
    this.fault = null;
    this.jwksFault = null;
  }

  /** The next token request gets this response instead of a token. */
  failNextToken(fault: TokenFault): void {
    this.fault = fault;
  }

  failJwks(status: number): void {
    this.jwksFault = { status };
  }

  readonly fetch: Fetcher = async (input, init) => {
    const request = asRequest(input, init);
    const url = new URL(request.url);
    const where = `${url.origin}${url.pathname}`;
    if (where === this.endpoints.jwksUrl) return this.serveJwks();
    if (where === this.endpoints.tokenUrl && request.method === 'POST') return this.serveToken(request);
    throw new Error(`the Google stub does not answer ${request.method} ${where}`);
  };

  private serveJwks(): Response {
    this.jwksFetches += 1;
    if (this.jwksFault !== null) return new Response('unavailable', { status: this.jwksFault.status });
    return Response.json(
      { keys: [{ ...this.publicJwk, kid: STUB_KID, alg: 'RS256', use: 'sig' }] },
      { headers: { 'cache-control': `public, max-age=${this.jwksMaxAge}, must-revalidate` } },
    );
  }

  private async serveToken(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    this.tokenRequests.push(form);
    const fault = this.fault;
    if (fault !== null) {
      this.fault = null;
      if (fault.delayMs) await new Promise((resolve) => setTimeout(resolve, fault.delayMs));
      return new Response(fault.body ?? '{"error":"server_error"}', { status: fault.status ?? 500 });
    }
    const refuse = (error: string): Response => Response.json({ error }, { status: 400 });
    if (form.get('grant_type') !== 'authorization_code') return refuse('unsupported_grant_type');
    const issued = this.codes.get(form.get('code') ?? '');
    if (issued === undefined || issued.used) return refuse('invalid_grant');
    issued.used = true;
    if (form.get('client_id') !== issued.clientId || form.get('client_secret') !== this.clientSecret) {
      return Response.json({ error: 'invalid_client' }, { status: 401 });
    }
    if (form.get('redirect_uri') !== issued.redirectUri) return refuse('redirect_uri_mismatch');
    const verifier = form.get('code_verifier') ?? '';
    if (createHash('sha256').update(verifier).digest('base64url') !== issued.codeChallenge)
      return refuse('invalid_grant');
    const idToken = await this.idTokenFor(issued);
    return Response.json({
      access_token: 'stub-access-token-not-used',
      expires_in: 3599,
      scope: 'openid https://www.googleapis.com/auth/userinfo.email',
      token_type: 'Bearer',
      id_token: idToken,
    });
  }

  private async idTokenFor(issued: IssuedCode): Promise<string> {
    const now = Math.floor(this.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: STUB_ISSUER,
      azp: issued.clientId,
      aud: issued.clientId,
      sub: issued.account.sub,
      email: issued.account.email,
      email_verified: issued.account.email_verified ?? true,
      nonce: issued.nonce,
      iat: now,
      exp: now + 3600,
      ...issued.options.claims,
    };
    for (const name of issued.options.omit ?? []) delete claims[name];
    return this.sign(claims, issued.options.variant ?? 'valid');
  }

  /** An ID token for `claims`, signed the way `variant` says. */
  async sign(
    claims: Record<string, unknown>,
    variant: TokenVariant = 'valid',
    extraHeader: Record<string, unknown> = {},
  ): Promise<string> {
    const header: Record<string, unknown> = { alg: 'RS256', kid: STUB_KID, typ: 'JWT', ...extraHeader };
    if (variant === 'alg-none') header.alg = 'none';
    if (variant === 'alg-hmac') header.alg = 'HS256';
    if (variant === 'alg-rs384') header.alg = 'RS384';
    if (variant === 'unknown-kid') header.kid = 'a-key-google-never-published';
    const head = b64(JSON.stringify(header));
    const body = b64(JSON.stringify(claims));
    const signingInput = `${head}.${body}`;

    if (variant === 'alg-none') return `${signingInput}.`;
    if (variant === 'alg-hmac') {
      // The classic confusion: sign with the published public key as if it were a shared secret.
      const secret = Buffer.from(this.publicJwk.n ?? '', 'base64url');
      return `${signingInput}.${createHmac('sha256', secret).update(signingInput).digest('base64url')}`;
    }
    const key = variant === 'wrong-key' ? this.foreign.privateKey : this.signing.privateKey;
    const signature = new Uint8Array(
      await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput)),
    );
    if (variant === 'tampered') {
      // A valid signature over one payload, attached to another.
      const other = b64(JSON.stringify({ ...claims, email: 'attacker@example.com' }));
      return `${head}.${other}.${b64(signature)}`;
    }
    return `${signingInput}.${b64(signature)}`;
  }
}
