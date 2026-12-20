// After an auth-worker restart: the grant must still produce a token.
import { readFileSync } from 'node:fs';
process.env.NO_PROXY = '127.0.0.1,localhost,::1';
const AS = 'http://127.0.0.1:10213';
const RS = 'http://127.0.0.1:10214';
const saved = JSON.parse(readFileSync(new URL('./out/persist.local.json', import.meta.url), 'utf8'));
const res = await fetch(`${AS}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: saved.refresh, client_id: saved.clientId }).toString(),
});
const body = await res.json();
console.log('refresh', res.status, { ...body, access_token: body.access_token ? `<${body.access_token.length} chars>` : undefined, refresh_token: body.refresh_token ? '<REFRESH_TOKEN>' : undefined });
if (body.access_token) {
  const probe = new URL(`${RS}/__rpc/validate`);
  probe.searchParams.set('resource', `${RS}/mcp`);
  probe.searchParams.set('token', body.access_token);
  console.log('validate-after-restart', JSON.stringify(await (await fetch(probe)).json()));
}
