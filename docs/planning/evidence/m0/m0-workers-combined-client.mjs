// One Worker in both roles: OAuthProvider (combined) on http://127.0.0.1:10215.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';

process.env.NO_PROXY = '127.0.0.1,localhost,::1';
const BASE = 'http://127.0.0.1:10215';
const RESOURCE = `${BASE}/mcp`;
const OUT = new URL('./out/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
const b64url = (b) => b.toString('base64url');
const sha256 = (s) => createHash('sha256').update(s).digest();
const transcript = [];
const log = (step, data) => {
  const line = { step, ...data };
  transcript.push(line);
  console.log(JSON.stringify(line));
};

for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
  const res = await fetch(`${BASE}${path}`);
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  log('discovery', { path, status: res.status, body });
  if (res.ok) writeFileSync(`${OUT}combined-discovery-${path.replace(/\//g, '_')}.json`, text);
}

const registration = { redirect_uris: ['https://combined.example.invalid/cb'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'], client_name: 'm0-combined' };
const regRes = await fetch(`${BASE}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(registration) });
const reg = await regRes.json();
log('dcr', { status: regRes.status, client_id: reg.client_id });

const verifier = b64url(randomBytes(32));
const authUrl = new URL(`${BASE}/authorize`);
authUrl.search = new URLSearchParams({
  response_type: 'code', client_id: reg.client_id, redirect_uri: registration.redirect_uris[0],
  scope: 'zotero.read', state: 'c', code_challenge: b64url(sha256(verifier)), code_challenge_method: 'S256', resource: RESOURCE,
}).toString();
const authorized = await fetch(authUrl, { redirect: 'manual' });
const location = authorized.headers.get('location');
log('authorize', { status: authorized.status, location: location?.replace(/code=[^&]+/, 'code=<AUTH_CODE>') });
const code = new URL(location).searchParams.get('code');

const tokenRes = await fetch(`${BASE}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: registration.redirect_uris[0], client_id: reg.client_id, code_verifier: verifier, resource: RESOURCE }).toString(),
});
const tokenBody = await tokenRes.json();
log('token', {
  status: tokenRes.status,
  request: { grant_type: 'authorization_code', code: '<AUTH_CODE>', redirect_uri: registration.redirect_uris[0], client_id: reg.client_id, code_verifier: '<PKCE_VERIFIER>', resource: RESOURCE },
  response: { ...tokenBody, access_token: tokenBody.access_token ? `<${tokenBody.access_token.length} chars, sha256 ${b64url(sha256(tokenBody.access_token))}>` : undefined },
});

const call = async (token, label) => {
  const res = await fetch(RESOURCE, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  log(`call:${label}`, { status: res.status, www_authenticate: res.headers.get('www-authenticate'), body });
};
await call(null, 'no-token');
await call(tokenBody.access_token, 'valid');

writeFileSync(`${OUT}combined-transcript.jsonl`, `${transcript.map((t) => JSON.stringify(t)).join('\n')}\n`);
