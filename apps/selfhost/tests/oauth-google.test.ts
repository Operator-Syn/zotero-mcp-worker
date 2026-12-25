import { beforeEach, describe, expect, it } from 'bun:test';
import {
  createGoogleClient,
  GOOGLE_ENDPOINTS,
  type GoogleClient,
  GoogleSignInError,
  pkceChallenge,
  randomToken,
} from '../src/oauth/google';
import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } from './helpers';
import { asRequest, GoogleStub, STUB_ISSUER, type TokenVariant } from './helpers/google-stub';

/**
 * The server never trusts Google's word for who someone is without checking it: the ID token is verified against
 * Google's published keys and against the sign-in that asked for it. Each test here hands the client something a
 * hostile or broken Google (or a man in the middle) could send, and expects a refusal that says why in a word for the
 * log and nothing a person could be shown.
 */

const REDIRECT = 'https://mcp.example.com/oauth/google/callback';
const OWNER = { sub: '110169484474386276334', email: 'Owner@Example.COM' };

let clock = Date.parse('2026-12-25T00:00:00Z');
const now = () => clock;
const stub = await GoogleStub.create({ clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET, now });

beforeEach(() => {
  clock = Date.parse('2026-12-25T00:00:00Z');
  stub.reset();
});

function clientFor(overrides: Partial<Parameters<typeof createGoogleClient>[0]> = {}): GoogleClient {
  return createGoogleClient({
    clientId: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    redirectUri: REDIRECT,
    endpoints: stub.endpoints,
    fetch: stub.fetch,
    now,
    ...overrides,
  });
}

/** One whole sign-in: the redirect, Google approving, and the code coming back. */
function signIn(client: GoogleClient, approve: Parameters<GoogleStub['approve']>[2] = {}, who = OWNER) {
  const nonce = randomToken();
  const codeVerifier = randomToken(48);
  const url = client.authorizeUrl({ state: 'state-1', nonce, codeChallenge: pkceChallenge(codeVerifier) });
  const code = stub.approve(url, who, approve).searchParams.get('code') ?? '';
  return {
    nonce,
    codeVerifier,
    code,
    complete: (override: Partial<{ nonce: string; codeVerifier: string }> = {}) =>
      client.completeSignIn({ code, codeVerifier, nonce, ...override }),
  };
}

async function refusal(promise: Promise<unknown>): Promise<GoogleSignInError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(GoogleSignInError);
    return error as GoogleSignInError;
  }
  throw new Error('expected the sign-in to be refused');
}

describe('sending the browser to Google', () => {
  it('asks for the identity and the email, once, for this client and this address, and ties the answer to this sign-in', () => {
    const verifier = randomToken(48);
    const url = new URL(clientFor().authorizeUrl({ state: 'S', nonce: 'N', codeChallenge: pkceChallenge(verifier) }));
    expect(`${url.origin}${url.pathname}`).toBe(stub.endpoints.authorizeUrl);
    const params = Object.fromEntries(url.searchParams);
    expect(params).toEqual({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: 'openid email',
      state: 'S',
      nonce: 'N',
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    // Nothing that keeps access to the person's Google account after sign-in.
    expect(url.searchParams.has('access_type')).toBe(false);
    expect(url.searchParams.has('login_hint')).toBe(false);
  });

  it('uses Google’s own addresses unless it is told otherwise, and only https ones', () => {
    expect(GOOGLE_ENDPOINTS.authorizeUrl).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(GOOGLE_ENDPOINTS.tokenUrl).toBe('https://oauth2.googleapis.com/token');
    expect(GOOGLE_ENDPOINTS.jwksUrl).toBe('https://www.googleapis.com/oauth2/v3/certs');
    expect([...GOOGLE_ENDPOINTS.issuers].sort()).toEqual(['accounts.google.com', 'https://accounts.google.com']);
    const url = createGoogleClient({ clientId: 'c', clientSecret: 's', redirectUri: REDIRECT }).authorizeUrl({
      state: 'S',
      nonce: 'N',
      codeChallenge: 'C',
    });
    expect(url.startsWith('https://accounts.google.com/o/oauth2/v2/auth?')).toBe(true);
  });

  it('makes tokens that cannot be guessed, and the S256 challenge the RFC says', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => randomToken()));
    expect(tokens.size).toBe(50);
    for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // RFC 7636 appendix B.
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
});

describe('a sign-in that is what it should be', () => {
  it('returns the Google account and its email, lower-cased', async () => {
    const identity = await signIn(clientFor()).complete();
    expect(identity).toEqual({ sub: OWNER.sub, email: 'owner@example.com' });
  });

  it('sends Google the code, the client and its secret, the address and the PKCE verifier, once', async () => {
    const attempt = signIn(clientFor());
    await attempt.complete();
    expect(stub.tokenRequests.length).toBe(1);
    expect(Object.fromEntries(stub.tokenRequests[0] ?? [])).toEqual({
      grant_type: 'authorization_code',
      code: attempt.code,
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: REDIRECT,
      code_verifier: attempt.codeVerifier,
    });
  });

  it('takes an audience that is a list when it names this client and Google says this client asked', async () => {
    const attempt = signIn(clientFor(), { claims: { aud: ['other-client', GOOGLE_CLIENT_ID], azp: GOOGLE_CLIENT_ID } });
    expect((await attempt.complete()).sub).toBe(OWNER.sub);
  });

  it('accepts the issuer in either of the two forms Google uses', async () => {
    const attempt = signIn(clientFor(), { claims: { iss: 'accounts.google.com' } });
    expect((await attempt.complete()).sub).toBe(OWNER.sub);
  });
});

describe('a token that is not Google’s', () => {
  it.each<[string, TokenVariant]>([
    ['signed by a key Google never published', 'wrong-key'],
    ['signed with no algorithm at all', 'alg-none'],
    ['signed with the public key as a shared secret', 'alg-hmac'],
    ['signed with an algorithm this server does not use', 'alg-rs384'],
    ['carrying a payload the signature does not cover', 'tampered'],
    ['naming a key Google does not publish', 'unknown-kid'],
  ])('is refused when it is %s', async (_name, variant) => {
    const error = await refusal(signIn(clientFor(), { variant }).complete());
    expect(error.reason).toBe('bad_token');
  });

  it.each([
    ['one part', 'abc'],
    ['two parts', 'abc.def'],
    ['four parts', 'a.b.c.d'],
    ['empty parts', '..'],
    ['characters that are not base64url', 'a b.c%d.e!f'],
    ['a header that is not json', `${Buffer.from('not json').toString('base64url')}.e30.AAAA`],
    ['a header that is json but not an object', `${Buffer.from('[1]').toString('base64url')}.e30.AAAA`],
  ])('is refused when it has %s', async (_name, token) => {
    stub.failNextToken({ status: 200, body: JSON.stringify({ id_token: token }) });
    const error = await refusal(signIn(clientFor()).complete());
    expect(error.reason).toBe('bad_token');
  });

  it('is refused when it is far larger than any Google token', async () => {
    stub.failNextToken({ status: 200, body: JSON.stringify({ id_token: `${'a'.repeat(9000)}.b.c` }) });
    expect((await refusal(signIn(clientFor()).complete())).reason).toBe('bad_token');
  });

  it('is refused when its header asks for a critical extension this server does not know, though it is properly signed', async () => {
    const client = clientFor();
    const claimsFor = (nonce: string) => ({
      iss: STUB_ISSUER,
      aud: GOOGLE_CLIENT_ID,
      sub: 's',
      email: 'a@b.co',
      email_verified: true,
      nonce,
      iat: Math.floor(clock / 1000),
      exp: Math.floor(clock / 1000) + 600,
    });
    // The same claims, signed by the real key, are accepted without the header and refused with it.
    const plain = signIn(client);
    stub.failNextToken({ status: 200, body: JSON.stringify({ id_token: await stub.sign(claimsFor(plain.nonce)) }) });
    expect((await plain.complete()).sub).toBe('s');

    const critical = signIn(client);
    const token = await stub.sign(claimsFor(critical.nonce), 'valid', { crit: ['exp'] });
    stub.failNextToken({ status: 200, body: JSON.stringify({ id_token: token }) });
    expect((await refusal(critical.complete())).reason).toBe('bad_token');
  });
});

describe('a token that is Google’s but is not for this sign-in', () => {
  const seconds = () => Math.floor(clock / 1000);

  it.each<[string, Record<string, unknown>]>([
    ['another issuer', { iss: 'https://evil.example' }],
    ['an issuer that only looks like Google', { iss: 'https://accounts.google.com.evil.example' }],
    ['no issuer', { iss: undefined }],
    ['another client’s audience', { aud: 'someone-elses-client.apps.googleusercontent.com' }],
    ['an audience list that leaves this client out', { aud: ['a', 'b'] }],
    ['an audience list that names this client but another asked', { aud: ['a', GOOGLE_CLIENT_ID], azp: 'a' }],
    ['an audience list with no authorized party', { aud: ['a', GOOGLE_CLIENT_ID], azp: undefined }],
    ['another authorized party', { azp: 'someone-else' }],
    ['an audience that is not a string', { aud: 42 }],
    ['an expiry in the past', { exp: seconds() - 1 }],
    ['an expiry of right now', { exp: seconds() }],
    ['an expiry that is not a number', { exp: String(seconds() + 600) }],
    ['an issue time far in the future', { iat: seconds() + 3600 }],
    ['no issue time', { iat: undefined }],
    ['another sign-in’s nonce', { nonce: 'a-different-nonce' }],
    ['a nonce of nothing', { nonce: '' }],
    ['no nonce', { nonce: undefined }],
    ['no subject', { sub: undefined }],
    ['an empty subject', { sub: '' }],
    ['a subject that is not a string', { sub: 12345 }],
    ['no email', { email: undefined }],
    ['an email that is not a string', { email: ['a@b.co'] }],
    ['an email with no @', { email: 'not-an-email' }],
    ['an email far longer than any', { email: `${'a'.repeat(300)}@example.com` }],
  ])('is refused with %s', async (_name, claims) => {
    const attempt = signIn(clientFor(), { claims });
    const error = await refusal(attempt.complete());
    expect(error.reason).toBe('bad_claims');
  });

  it.each<[string, Record<string, unknown>]>([
    ['an email Google says is not verified', { email_verified: false }],
    ['an email whose verification is the text "true"', { email_verified: 'true' }],
    ['an email whose verification is the text "false"', { email_verified: 'false' }],
    ['an email whose verification is a number', { email_verified: 1 }],
    ['an email whose verification is not stated', { email_verified: undefined }],
  ])('is refused with %s', async (_name, claims) => {
    const attempt = signIn(clientFor(), { claims });
    expect((await refusal(attempt.complete())).reason).toBe('email_unverified');
  });

  it('is refused when the nonce this sign-in expects is not the one Google signed, even if the token is otherwise perfect', async () => {
    const attempt = signIn(clientFor());
    expect((await refusal(attempt.complete({ nonce: 'a-nonce-from-another-sign-in' }))).reason).toBe('bad_claims');
  });

  it('is refused when it has expired by the time it is checked, although it was fine when issued', async () => {
    // Google issues for an hour; this server's clock is two hours on when the token reaches it.
    const attempt = signIn(clientFor({ now: () => clock + 2 * 3600 * 1000 }));
    expect((await refusal(attempt.complete())).reason).toBe('bad_claims');
  });
});

describe('Google not giving a token at all', () => {
  it.each([
    ['refusing the code', { status: 400, body: '{"error":"invalid_grant"}' }],
    ['refusing the client', { status: 401, body: '{"error":"invalid_client"}' }],
    ['failing', { status: 500, body: 'oops' }],
    ['redirecting', { status: 302, body: '' }],
    ['answering with something that is not json', { status: 200, body: '<html>captive portal</html>' }],
    ['answering with json that is not an object', { status: 200, body: '[1,2]' }],
    ['answering with no ID token', { status: 200, body: '{"access_token":"x"}' }],
    ['answering with an ID token that is not text', { status: 200, body: '{"id_token":{"a":1}}' }],
    ['answering with an empty ID token', { status: 200, body: '{"id_token":""}' }],
    ['answering with far more than a token response', { status: 200, body: `{"id_token":"${'a'.repeat(200_000)}"}` }],
  ])('is a refusal when Google is %s', async (_name, fault) => {
    stub.failNextToken(fault);
    expect((await refusal(signIn(clientFor()).complete())).reason).toBe('exchange_failed');
  });

  it('is a refusal when Google cannot be reached', async () => {
    const down = clientFor({ fetch: async () => Promise.reject(new TypeError('connect ECONNREFUSED')) });
    expect((await refusal(signIn(down).complete())).reason).toBe('exchange_failed');
  });

  it('is a refusal, and not a wait, when Google is too slow', async () => {
    const client = clientFor({ timeoutMs: 50 });
    stub.failNextToken({ status: 200, body: '{}', delayMs: 2000 });
    const started = performance.now();
    expect((await refusal(signIn(client).complete())).reason).toBe('exchange_failed');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('is a refusal when a code is used a second time, as Google itself refuses it', async () => {
    const attempt = signIn(clientFor());
    await attempt.complete();
    expect((await refusal(attempt.complete())).reason).toBe('exchange_failed');
  });

  it('is a refusal when the PKCE verifier is not the one that made the challenge', async () => {
    const attempt = signIn(clientFor());
    expect((await refusal(attempt.complete({ codeVerifier: randomToken(48) }))).reason).toBe('exchange_failed');
  });
});

describe('Google’s published keys', () => {
  it('are fetched once and kept for as long as Google says, then fetched again', async () => {
    const client = clientFor();
    await signIn(client).complete();
    await signIn(client).complete();
    expect(stub.jwksFetches).toBe(1);
    clock += 3599 * 1000;
    await signIn(client).complete();
    expect(stub.jwksFetches).toBe(1);
    clock += 2 * 1000;
    await signIn(client).complete();
    expect(stub.jwksFetches).toBe(2);
  });

  it('are kept no longer than a day and no shorter than a minute, whatever Google says', async () => {
    stub.jwksMaxAge = 10 * 24 * 3600;
    const long = clientFor();
    await signIn(long).complete();
    clock += 25 * 3600 * 1000;
    await signIn(long).complete();
    expect(stub.jwksFetches).toBe(2);

    stub.reset();
    stub.jwksMaxAge = 1;
    const short = clientFor();
    await signIn(short).complete();
    clock += 30 * 1000;
    await signIn(short).complete();
    expect(stub.jwksFetches).toBe(1);
    clock += 31 * 1000;
    await signIn(short).complete();
    expect(stub.jwksFetches).toBe(2);
  });

  it('are fetched again at most once a minute for a key id they do not list, so a forged id cannot make it hammer Google', async () => {
    const client = clientFor();
    await signIn(client).complete();
    expect(stub.jwksFetches).toBe(1);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await refusal(signIn(client, { variant: 'unknown-kid' }).complete())).reason).toBe('bad_token');
    }
    expect(stub.jwksFetches).toBe(1);
    clock += 61 * 1000;
    await refusal(signIn(client, { variant: 'unknown-kid' }).complete());
    expect(stub.jwksFetches).toBe(2);
  });

  it('are a refusal when Google will not serve them, and the failure is not remembered once they are back', async () => {
    const client = clientFor();
    stub.failJwks(503);
    expect((await refusal(signIn(client).complete())).reason).toBe('keys_unavailable');
    stub.reset();
    expect((await signIn(client).complete()).sub).toBe(OWNER.sub);
  });

  it('are a refusal when what is served is not a key set', async () => {
    const client = clientFor({
      fetch: async (input, init) => {
        const url = new URL(asRequest(input, init).url);
        return url.pathname === new URL(stub.endpoints.jwksUrl).pathname
          ? Response.json({ keys: 'nope' })
          : stub.fetch(input, init);
      },
    });
    expect((await refusal(signIn(client).complete())).reason).toBe('keys_unavailable');
  });
});

describe('what a refusal reveals', () => {
  it('never carries the secret, the code, the verifier or the token, which would end up in a log', async () => {
    const attempt = signIn(clientFor(), { variant: 'wrong-key' });
    const error = await refusal(attempt.complete());
    const text = `${error.message} ${error.reason} ${error.stack ?? ''}`;
    for (const secret of [GOOGLE_CLIENT_SECRET, attempt.code, attempt.codeVerifier, attempt.nonce]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/eyJ/); // the start of any base64url JSON, so of any JWT segment
  });
});
