import { createHash, randomBytes, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { writeFileSync } from 'node:fs';

process.env.NO_PROXY = '127.0.0.1,localhost,::1';
process.env.no_proxy = process.env.NO_PROXY;

const ISSUER = 'http://127.0.0.1:10211';
const RESOURCE_CANONICAL = 'https://zotero-mcp.syn-forge.com/mcp';
const RESOURCE_OTHER = 'https://example.invalid/mcp';
const REDIRECT_URI = 'https://client.example.invalid/cb';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const jar = new Map();

function cookieHeader() {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function req(url, { method = 'GET', body, follow = false } = {}) {
  const headers = {};
  if (jar.size) headers.cookie = cookieHeader();
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(body).toString();
  }
  const res = await fetch(url, { method, headers, body: payload, redirect: 'manual' });
  const setCookies = res.headers.getSetCookie?.() ?? [];
  for (const c of setCookies) {
    const [pair] = c.split(';');
    const idx = pair.indexOf('=');
    jar.set(pair.slice(0, idx), pair.slice(idx + 1));
  }
  const text = await res.text();
  const location = res.headers.get('location');
  if (follow && location) return req(new URL(location, url).toString(), { method: 'GET' });
  return { status: res.status, headers: res.headers, text, location: location ? new URL(location, url).toString() : null };
}

const transcript = [];
const log = (entry) => {
  transcript.push(entry);
  console.log(JSON.stringify(entry));
};

// ---- 1. discovery -----------------------------------------------------------
const discoveryRes = await req(`${ISSUER}/.well-known/openid-configuration`);
const discovery = JSON.parse(discoveryRes.text);
writeFileSync('discovery.json', JSON.stringify(discovery, null, 2) + '\n');
log({ step: 'discovery', status: discoveryRes.status, issuer: discovery.issuer });

const aasRes = await req(`${ISSUER}/.well-known/oauth-authorization-server`);
log({ step: 'discovery-oauth-authorization-server', status: aasRes.status, body: aasRes.text.slice(0, 200) });

// ---- 2. dynamic client registration ----------------------------------------
const regBody = {
  redirect_uris: [REDIRECT_URI],
  token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code'],
  response_types: ['code'],
  client_name: 'm0-identity-spike',
  scope: 'zotero.read',
};
const regRes = await fetch(discovery.registration_endpoint, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(regBody),
});
const registration = await regRes.json();
log({
  step: 'register',
  status: regRes.status,
  request: regBody,
  response_keys: Object.keys(registration),
  client_id: registration.client_id,
  registration_client_uri: registration.registration_client_uri,
  token_endpoint_auth_method: registration.token_endpoint_auth_method,
});
if (regRes.status !== 201) throw new Error(`registration failed: ${JSON.stringify(registration)}`);

// ---- 3. authorization code + PKCE per resource -----------------------------
async function authorize(resource, account) {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(8));
  const authUrl = new URL(discovery.authorization_endpoint);
  authUrl.search = new URLSearchParams({
    client_id: registration.client_id,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: 'zotero.read',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(resource ? { resource } : {}),
  }).toString();

  jar.clear();
  let res = await req(authUrl.toString());
  log({ step: 'authorize', resource, status: res.status, location: res.location });
  if (res.status !== 303 || !res.location) throw new Error(`auth did not prompt: ${res.status} ${res.text.slice(0, 200)}`);

  const detectPrompt = (html) => (/name="prompt" value="login"/.test(html) ? 'login'
    : /name="prompt" value="consent"/.test(html) ? 'consent' : 'unknown');

  let interactionUrl = res.location;
  let target = null;
  for (let round = 0; round < 4 && !target; round += 1) {
    res = await req(interactionUrl);
    const prompt = detectPrompt(res.text);
    log({ step: 'interaction-page', round, status: res.status, prompted: prompt });
    if (prompt === 'login') {
      res = await req(interactionUrl, { method: 'POST', body: { prompt: 'login', login: account } });
      log({ step: 'submit-login', account, status: res.status, location: res.location });
    } else if (prompt === 'consent') {
      res = await req(interactionUrl, { method: 'POST', body: { prompt: 'consent' } });
      log({ step: 'submit-consent', status: res.status, location: res.location });
    } else {
      throw new Error(`unexpected interaction page at ${interactionUrl}`);
    }
    if (res.status !== 303 || !res.location) throw new Error(`interaction submit failed: ${res.status} ${res.text.slice(0, 300)}`);

    let loc = res.location;
    for (let hop = 0; hop < 6; hop += 1) {
      if (!loc.startsWith(ISSUER)) {
        target = loc;
        break;
      }
      const hopRes = await req(loc);
      log({ step: 'resume', status: hopRes.status, location: hopRes.location });
      if (hopRes.status === 200) {
        interactionUrl = loc;
        break;
      }
      if (hopRes.status === 303 && hopRes.location) {
        loc = hopRes.location;
        continue;
      }
      throw new Error(`resume failed: ${hopRes.status} ${hopRes.text.slice(0, 300)}`);
    }
  }
  if (!target) throw new Error('authorization never redirected to the client');

  const redirect = new URL(target);
  if (redirect.searchParams.get('error')) {
    throw new Error(`authorization error: ${redirect.searchParams.get('error')} ${redirect.searchParams.get('error_description')}`);
  }
  const code = redirect.searchParams.get('code');
  if (!code) throw new Error(`no code in redirect: ${res.location}`);
  return { code, verifier, state };
}

async function token(resource, account) {
  const { code, verifier } = await authorize(resource, account);
  const tokenRes = await fetch(discovery.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: registration.client_id,
      redirect_uri: REDIRECT_URI,
      code,
      code_verifier: verifier,
      ...(resource ? { resource } : {}),
    }).toString(),
  });
  const body = await tokenRes.json();
  log({
    step: 'token',
    resource,
    status: tokenRes.status,
    body_keys: Object.keys(body),
    token_type: body.token_type,
    expires_in: body.expires_in,
    scope: body.scope,
    error: body.error,
    error_description: body.error_description,
  });
  if (tokenRes.status !== 200) throw new Error(`token request failed: ${JSON.stringify(body)}`);
  return body;
}

const decode = (jwt) => {
  const [header, payload, signature] = jwt.split('.');
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString()),
    payload: JSON.parse(Buffer.from(payload, 'base64url').toString()),
    signingInput: `${header}.${payload}`,
    signature,
    segments: jwt.split('.').length,
  };
};

const canonicalToken = await token(RESOURCE_CANONICAL, 'user-canonical');
const otherToken = await token(RESOURCE_OTHER, 'user-other');

// ---- 3b. the token exchange must not be able to retarget the granted resource
const crossAuth = await authorize(RESOURCE_CANONICAL, 'user-cross');
const crossRes = await fetch(discovery.token_endpoint, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: registration.client_id,
    redirect_uri: REDIRECT_URI,
    code: crossAuth.code,
    code_verifier: crossAuth.verifier,
    resource: RESOURCE_OTHER,
  }).toString(),
});
const crossBody = await crossRes.json();
log({
  step: 'cross-resource-redeem',
  requested_at_authorization: RESOURCE_CANONICAL,
  requested_at_token: RESOURCE_OTHER,
  status: crossRes.status,
  error: crossBody.error,
  error_description: crossBody.error_description,
  got_access_token: 'access_token' in crossBody,
});

// ---- 3c. no resource parameter at all --------------------------------------
const noResourceAuth = await authorize(null, 'user-no-resource');
const noResourceRes = await fetch(discovery.token_endpoint, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: registration.client_id,
    redirect_uri: REDIRECT_URI,
    code: noResourceAuth.code,
    code_verifier: noResourceAuth.verifier,
  }).toString(),
});
const noResourceBody = await noResourceRes.json();
log({
  step: 'no-resource-token',
  status: noResourceRes.status,
  error: noResourceBody.error,
  error_description: noResourceBody.error_description,
  body_keys: Object.keys(noResourceBody),
});

const canonical = decode(canonicalToken.access_token);
const other = decode(otherToken.access_token);

log({
  step: 'decode',
  canonical: { header: canonical.header, payload: canonical.payload },
  other: { header: other.header, payload: other.payload },
});

// ---- 4. verify signatures against the published JWKS, then check audience ---
const jwksRes = await fetch(discovery.jwks_uri);
const jwks = await jwksRes.json();

function verifyJwt(decoded) {
  const jwk = jwks.keys.find((k) => k.kid === decoded.header.kid) ?? jwks.keys.find((k) => k.kty === 'RSA');
  if (!jwk) return { signature_valid: false, reason: 'no matching key' };
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  const sig = Buffer.from(decoded.signature, 'base64url');
  const ok = cryptoVerify('RSA-SHA256', Buffer.from(decoded.signingInput), key, sig);
  return { signature_valid: ok, kid: jwk.kid, alg: decoded.header.alg };
}

// Stand-in for the Worker's resource server: the same three checks M2 will run.
function resourceServerCheck(label, decoded, expectedAudience) {
  const sig = verifyJwt(decoded);
  const { payload } = decoded;
  const checks = {
    signature_valid: sig.signature_valid,
    iss_matches: payload.iss === ISSUER,
    aud_matches: payload.aud === expectedAudience,
    exp_in_future: typeof payload.exp === 'number' && payload.exp * 1000 > Date.now(),
  };
  const accepted = Object.values(checks).every(Boolean);
  const result = {
    label,
    expected_audience: expectedAudience,
    token_aud: payload.aud,
    ...checks,
    verdict: accepted ? 'ACCEPT' : 'REJECT',
    http_status: accepted ? 200 : 401,
    www_authenticate: accepted ? null : 'Bearer error="invalid_token", error_description="audience mismatch"',
  };
  log({ step: 'resource-server-check', ...result });
  return result;
}

const canonicalAtCanonical = resourceServerCheck('canonical token presented to canonical resource', canonical, RESOURCE_CANONICAL);
const otherAtCanonical = resourceServerCheck('other-resource token presented to canonical resource', other, RESOURCE_CANONICAL);
const canonicalAtOther = resourceServerCheck('canonical token presented to other resource', canonical, RESOURCE_OTHER);
const otherAtOther = resourceServerCheck('other-resource token presented to other resource', other, RESOURCE_OTHER);

// ---- 5. record --------------------------------------------------------------
const evidence = {
  measured_at: new Date().toISOString(),
  provider_package: {
    name: 'oidc-provider',
    version: (await Bun.file('node_modules/oidc-provider/package.json').json()).version,
  },
  issuer: ISSUER,
  discovery: {
    file: 'docs/planning/evidence/m0-discovery.json',
    present: {
      registration_endpoint: discovery.registration_endpoint ?? null,
      client_id_metadata_document_supported: discovery.client_id_metadata_document_supported ?? null,
      code_challenge_methods_supported: discovery.code_challenge_methods_supported ?? null,
      authorization_endpoint: discovery.authorization_endpoint ?? null,
      token_endpoint: discovery.token_endpoint ?? null,
      jwks_uri: discovery.jwks_uri ?? null,
    },
  },
  registration: {
    status: 201,
    mechanism: 'dynamic client registration (RFC 7591) at registration_endpoint',
    auth_method: registration.token_endpoint_auth_method,
    client_id: registration.client_id,
    grant_types: registration.grant_types,
    response_types: registration.response_types,
  },
  tokens: {
    [RESOURCE_CANONICAL]: {
      request: { authorization: { scope: 'zotero.read', resource: RESOURCE_CANONICAL }, token: { resource: RESOURCE_CANONICAL } },
      response: { token_type: canonicalToken.token_type, expires_in: canonicalToken.expires_in, scope: canonicalToken.scope },
      header: canonical.header,
      claims: canonical.payload,
    },
    [RESOURCE_OTHER]: {
      request: { authorization: { scope: 'zotero.read', resource: RESOURCE_OTHER }, token: { resource: RESOURCE_OTHER } },
      response: { token_type: otherToken.token_type, expires_in: otherToken.expires_in, scope: otherToken.scope },
      header: other.header,
      claims: other.payload,
    },
  },
  jwks: { keys: jwks.keys.map((k) => ({ kty: k.kty, kid: k.kid, alg: k.alg, use: k.use })) },
  resource_is_not_cosmetic: {
    cross_resource_redeem: {
      granted_at_authorization: RESOURCE_CANONICAL,
      requested_at_token: RESOURCE_OTHER,
      status: crossRes.status,
      error: crossBody.error,
      error_description: crossBody.error_description,
      access_token_issued: 'access_token' in crossBody,
    },
    no_resource_parameter: {
      status: noResourceRes.status,
      error: noResourceBody.error,
      error_description: noResourceBody.error_description,
    },
  },
  audience_binding: {
    canonical_aud: canonical.payload.aud,
    other_aud: other.payload.aud,
    distinct: canonical.payload.aud !== other.payload.aud,
  },
  resource_server_checks: [canonicalAtCanonical, otherAtCanonical, canonicalAtOther, otherAtOther],
};

writeFileSync('claims.json', JSON.stringify(evidence, null, 2) + '\n');
writeFileSync('transcript.json', JSON.stringify(transcript, null, 2) + '\n');
console.log('WROTE claims.json and transcript.json');
