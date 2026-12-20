// Mint one token for the persistence test, keep the raw string locally only.
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

process.env.NO_PROXY = '127.0.0.1,localhost,::1';
const AS = 'http://127.0.0.1:10213';
const RS = 'http://127.0.0.1:10214';
const b64url = (b) => b.toString('base64url');
const sha256 = (s) => createHash('sha256').update(s).digest();

const client = await fetch(`${AS}/oauth/register`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ redirect_uris: ['https://persist.example.invalid/cb'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'], client_name: 'persist' }),
}).then((r) => r.json());

const verifier = b64url(randomBytes(32));
const url = new URL(`${AS}/authorize`);
url.search = new URLSearchParams({
  response_type: 'code', client_id: client.client_id, redirect_uri: 'https://persist.example.invalid/cb',
  scope: 'zotero.read', state: 'p', code_challenge: b64url(sha256(verifier)), code_challenge_method: 'S256', resource: `${RS}/mcp`,
}).toString();
const authorized = await fetch(url, { redirect: 'manual' });
const code = new URL(authorized.headers.get('location')).searchParams.get('code');
const token = await fetch(`${AS}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: 'https://persist.example.invalid/cb', client_id: client.client_id, code_verifier: verifier, resource: `${RS}/mcp` }).toString(),
}).then((r) => r.json());

const check = async () => {
  const probe = new URL(`${RS}/__rpc/validate`);
  probe.searchParams.set('resource', `${RS}/mcp`);
  probe.searchParams.set('token', token.access_token);
  return (await fetch(probe)).json();
};
console.log('minted', { client_id: client.client_id, sha256: b64url(sha256(token.access_token)), length: token.access_token.length });
console.log('before-restart', JSON.stringify(await check()));
writeFileSync(new URL('./out/persist.local.json', import.meta.url).pathname, JSON.stringify({ token: token.access_token, refresh: token.refresh_token, clientId: client.client_id, redirectUri: 'https://persist.example.invalid/cb' }, null, 2));
