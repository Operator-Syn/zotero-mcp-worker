// m0-workers client: drives @cloudflare/workers-oauth-provider@1.5.0 split-role harness.
// Loopback only. Writes evidence files and a local tokens file that must never be copied
// into the repository.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';

process.env.NO_PROXY = '127.0.0.1,localhost,::1';
process.env.no_proxy = '127.0.0.1,localhost,::1';

const AS = 'http://127.0.0.1:10213';
const RS = 'http://127.0.0.1:10214';
const CANONICAL = `${RS}/mcp`;
const OTHER = `${RS}/other`;
const OUT = new URL('./out/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

const transcript = [];
const log = (step, data) => {
  const line = { step, ...data };
  transcript.push(line);
  console.log(JSON.stringify(line));
};

const b64url = (buf) => buf.toString('base64url');
const sha256 = (s) => createHash('sha256').update(s).digest();

const form = (params) => new URLSearchParams(params).toString();
const redactToken = (t, placeholder = '<ACCESS_TOKEN>') =>
  t == null ? null : { placeholder, sha256: b64url(sha256(t)), prefix: t.slice(0, 4), length: t.length, colon_parts: t.split(':').length };

async function getJson(path, init) {
  const res = await fetch(`${AS}${path}`, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, headers: Object.fromEntries(res.headers), body };
}

function pkce() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(sha256(verifier)) };
}

async function authorizeFrom(url) {
  const res = await fetch(url, { redirect: 'manual' });
  const location = res.headers.get('location');
  const text = res.status === 302 ? '' : await res.text();
  return { status: res.status, location, body: text.slice(0, 4000), headers: Object.fromEntries(res.headers) };
}

async function tokenExchange(params) {
  const body = form(params);
  const res = await fetch(`${AS}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, request_body: body, response: parsed, headers: Object.fromEntries(res.headers) };
}

async function fullFlow({ clientId, redirectUri, resource, scope = 'zotero.read', label }) {
  const { verifier, challenge } = pkce();
  const state = b64url(randomBytes(8));
  const url = new URL(`${AS}/authorize`);
  url.search = form({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(resource ? { resource } : {}),
  });
  const authorized = await authorizeFrom(url);
  log(`authorize:${label}`, { request_url: url.toString(), status: authorized.status, location: authorized.location?.replace(/code=[^&]+/, 'code=<AUTH_CODE>'), body: authorized.body });
  if (authorized.status !== 302) return { authorized };
  const code = new URL(authorized.location).searchParams.get('code');
  const exchanged = await tokenExchange({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: verifier,
    ...(resource ? { resource } : {}),
  });
  log(`token:${label}`, {
    ...exchanged,
    request_body: exchanged.request_body.replace(/code=[^&]+/, 'code=<AUTH_CODE>').replace(/code_verifier=[^&]+/, 'code_verifier=<PKCE_VERIFIER>'),
    response: { ...exchanged.response, access_token: redactToken(exchanged.response.access_token), refresh_token: redactToken(exchanged.response.refresh_token, '<REFRESH_TOKEN>') },
  });
  return { authorized, exchanged, code, verifier };
}

async function rpcValidate(resource, token, label) {
  const url = new URL(`${RS}/__rpc/validate`);
  url.searchParams.set('resource', resource);
  url.searchParams.set('token', token);
  const res = await fetch(url);
  const body = await res.json();
  log(`rpc-validate:${label}`, { resource, status: res.status, result: body.outcome === null ? null : { ...body.outcome, props: body.outcome.props } });
  return body.outcome;
}

async function resourceCall(path, token, label) {
  const res = await fetch(`${RS}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text.slice(0, 2000);
  }
  log(`resource-call:${label}`, {
    path,
    status: res.status,
    www_authenticate: res.headers.get('www-authenticate'),
    body,
  });
  return { status: res.status, wwwAuthenticate: res.headers.get('www-authenticate'), body };
}

// 1. Discovery documents, verbatim.
for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
  const res = await fetch(`${AS}${path}`);
  const text = await res.text();
  log('discovery', { path, status: res.status, content_type: res.headers.get('content-type'), bytes: text.length });
  writeFileSync(`${OUT}discovery-${path.replace(/\//g, '_')}.json`, text);
  writeFileSync(`${OUT}discovery-meta-${path.replace(/\//g, '_')}.json`, JSON.stringify({ status: res.status, headers: Object.fromEntries(res.headers) }, null, 2));
}

// 2. Protected resource metadata.
for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
  const res = await fetch(`${RS}${path}`);
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  log('protected-resource-metadata', { path, status: res.status, body, raw_length: text.length });
  writeFileSync(`${OUT}prm-${path.replace(/\//g, '_')}.json`, JSON.stringify({ status: res.status, headers: Object.fromEntries(res.headers), body }, null, 2));
}

// 3. Dynamic client registration.
const redirectUri = 'https://client.example.invalid/cb';
const registrationRequest = {
  redirect_uris: [redirectUri],
  token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  client_name: 'm0-workers-spike',
  scope: 'zotero.read',
};
const dcr = await getJson('/oauth/register', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(registrationRequest),
});
log('dcr', { request: registrationRequest, status: dcr.status, response: { ...dcr.body, registration_access_token: dcr.body?.registration_access_token ? '<REGISTRATION_ACCESS_TOKEN>' : undefined } });
writeFileSync(`${OUT}dcr.json`, JSON.stringify({ request: registrationRequest, status: dcr.status, headers: dcr.headers, response: { ...dcr.body, registration_access_token: dcr.body?.registration_access_token ? '<REGISTRATION_ACCESS_TOKEN>' : undefined } }, null, 2));
const dcClientId = dcr.body.client_id;

// 4. Pre-registered client, created by application code (createClient), not DCR.
const seeded = await getJson('/__seed-client', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    redirectUris: ['https://preregistered.example.invalid/cb'],
    tokenEndpointAuthMethod: 'none',
    clientName: 'm0-preregistered',
    scope: 'zotero.read',
  }),
});
log('pre-registered', { status: seeded.status, client_id: seeded.body.client_id, keys: Object.keys(seeded.body) });
const preClientId = seeded.body.clientId;

// 5. Canonical token via DCR client.
const canonical = await fullFlow({ clientId: dcClientId, redirectUri, resource: CANONICAL, label: 'canonical' });
const canonicalToken = canonical.exchanged.response.access_token;

// 6. Token for another resource.
const other = await fullFlow({ clientId: dcClientId, redirectUri, resource: OTHER, label: 'other-resource' });
const otherToken = other.exchanged.response.access_token;

// 7. Pre-registered client flow.
const pre = await fullFlow({ clientId: preClientId, redirectUri: 'https://preregistered.example.invalid/cb', resource: CANONICAL, label: 'pre-registered' });

// 8. Unregistered / unknown client, DCR on.
const unknownClient = await authorizeFrom(
  (() => {
    const url = new URL(`${AS}/authorize`);
    url.search = form({ response_type: 'code', client_id: 'no-such-client', redirect_uri: redirectUri, scope: 'zotero.read', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: CANONICAL });
    return url;
  })(),
);
log('unknown-client', { status: unknownClient.status, body: unknownClient.body, location: unknownClient.location });

// 9. CIMD with the flag off: an https URL as client_id.
const cimdClientId = 'https://client.example.invalid/oauth/client.json';
const cimdOff = await authorizeFrom(
  (() => {
    const url = new URL(`${AS}/authorize`);
    url.search = form({ response_type: 'code', client_id: cimdClientId, redirect_uri: redirectUri, scope: 'zotero.read', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: CANONICAL });
    return url;
  })(),
);
log('cimd-flag-off', { client_id: cimdClientId, status: cimdOff.status, body: cimdOff.body, location: cimdOff.location });

// 10. resource omitted with two registered resources.
const noResource = await authorizeFrom(
  (() => {
    const url = new URL(`${AS}/authorize`);
    url.search = form({ response_type: 'code', client_id: dcClientId, redirect_uri: redirectUri, scope: 'zotero.read', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' });
    return url;
  })(),
);
log('authorize-no-resource', { status: noResource.status, body: noResource.body, location: noResource.location });

// 11. resource not registered.
const badResource = await authorizeFrom(
  (() => {
    const url = new URL(`${AS}/authorize`);
    url.search = form({ response_type: 'code', client_id: dcClientId, redirect_uri: redirectUri, scope: 'zotero.read', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: 'https://elsewhere.example.invalid/mcp' });
    return url;
  })(),
);
log('authorize-unregistered-resource', { status: badResource.status, body: badResource.body, location: badResource.location });

// 12. Redeem a fresh code granted for one resource with another resource. A separate
// client, so this authorization cannot revoke the grants behind the tokens above.
const crossClientId = (
  await getJson('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...registrationRequest, client_name: 'm0-cross-redeem' }),
  })
).body.client_id;
const crossAuth = await (async () => {
  const { verifier, challenge } = pkce();
  const url = new URL(`${AS}/authorize`);
  url.search = form({ response_type: 'code', client_id: crossClientId, redirect_uri: redirectUri, scope: 'zotero.read', state: 'cross', code_challenge: challenge, code_challenge_method: 'S256', resource: OTHER });
  const res = await fetch(url, { redirect: 'manual' });
  const code = new URL(res.headers.get('location')).searchParams.get('code');
  return { code, verifier };
})();
if (crossAuth.code) {
  const cross = await tokenExchange({
    grant_type: 'authorization_code',
    code: crossAuth.code,
    redirect_uri: redirectUri,
    client_id: crossClientId,
    code_verifier: crossAuth.verifier,
    resource: CANONICAL,
  });
  log('cross-resource-redeem', {
    requested_at_authorization: OTHER,
    requested_at_token: CANONICAL,
    ...cross,
    request_body: cross.request_body.replace(/code=[^&]+/, 'code=<AUTH_CODE>').replace(/code_verifier=[^&]+/, 'code_verifier=<PKCE_VERIFIER>'),
  });
}

// 13. Token shape, from the raw string only.
log('token-shape', { ...redactToken(canonicalToken), first_segment_bytes: canonicalToken.split(':')[0]?.length, segments: canonicalToken.split(':').map((s) => ({ length: s.length, looks_jwt: s.split('.').length === 3 })) });

// 14. Service-binding validateToken outcomes.
await rpcValidate(CANONICAL, canonicalToken, 'valid');
await rpcValidate(CANONICAL, otherToken, 'wrong-resource');
await rpcValidate(OTHER, otherToken, 'valid-for-other');
await rpcValidate(CANONICAL, 'not-a-real-token', 'unknown');
await rpcValidate(CANONICAL, `${canonicalToken}tampered`, 'tampered');

// 15. HTTP resource-server behaviour.
await resourceCall('/mcp', null, 'no-token');
await resourceCall('/mcp', canonicalToken, 'valid');
await resourceCall('/mcp', otherToken, 'wrong-resource');
await resourceCall('/mcp', 'not-a-real-token', 'unknown');

// 16. What KV holds, and whether the bearer string is in it.
const kv = await getJson(`/__kv?needle=${encodeURIComponent(canonicalToken)}`);
log('kv-inventory', { status: kv.status, ...kv.body });
writeFileSync(`${OUT}kv-inventory.json`, JSON.stringify(kv.body, null, 2));

// 17. Expiry: accessTokenTTL is 60 s; wait it out, then ask both sides again.
log('expiry-wait', { seconds: 65 });
await new Promise((r) => setTimeout(r, 65_000));
await rpcValidate(CANONICAL, canonicalToken, 'expired');
await resourceCall('/mcp', canonicalToken, 'expired');

// 18. Restart checks are a separate script; publish the tokens it needs locally only.
writeFileSync(
  `${OUT}tokens.local.json`,
  JSON.stringify({ canonical: canonicalToken, other: otherToken, pre: pre.exchanged.response.access_token, refresh: canonical.exchanged.response.refresh_token, clientId: dcClientId, redirectUri }, null, 2),
);
writeFileSync(`${OUT}transcript.jsonl`, `${transcript.map((t) => JSON.stringify(t)).join('\n')}\n`);
console.log(`\nwrote ${transcript.length} transcript lines to ${OUT}`);
