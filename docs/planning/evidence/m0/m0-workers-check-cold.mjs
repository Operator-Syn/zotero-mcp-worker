// Cold KV: nothing from the previous run may survive.
import { readFileSync } from 'node:fs';
process.env.NO_PROXY = '127.0.0.1,localhost,::1';
const AS = 'http://127.0.0.1:10213';
const RS = 'http://127.0.0.1:10214';
const saved = JSON.parse(readFileSync(new URL('./out/persist.local.json', import.meta.url), 'utf8'));

const discovery = await fetch(`${AS}/.well-known/oauth-authorization-server`);
console.log('discovery-after-wipe', discovery.status, (await discovery.text()).length, 'bytes');
console.log('kv-after-wipe', await fetch(`${AS}/__kv`).then((r) => r.text()));

const refresh = await fetch(`${AS}/oauth/token`, {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: saved.refresh, client_id: saved.clientId }).toString(),
});
console.log('refresh-after-wipe', refresh.status, await refresh.text());

const probe = new URL(`${RS}/__rpc/validate`);
probe.searchParams.set('resource', `${RS}/mcp`);
probe.searchParams.set('token', saved.token);
console.log('validate-old-token', await fetch(probe).then((r) => r.text()));

const authUrl = new URL(`${AS}/authorize`);
authUrl.search = new URLSearchParams({ response_type: 'code', client_id: saved.clientId, redirect_uri: saved.redirectUri, scope: 'zotero.read', state: 'c', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: `${RS}/mcp` }).toString();
const auth = await fetch(authUrl, { redirect: 'manual' });
console.log('authorize-old-client', auth.status, await auth.text());
