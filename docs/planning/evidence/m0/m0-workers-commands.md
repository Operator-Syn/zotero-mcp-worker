# Exact commands for the `@cloudflare/workers-oauth-provider` harness

Everything below ran on 2026-12-20 on `linux 7.3.9-1-garuda` (x64), loopback only, with no
Cloudflare account and no deployment. The scratch directory is outside the repository:

```
~/.hermes/cache/scratch/m0-workers-provider/
  p.tgz                      the npm tarball this run measured
  harness/                   package.json, node_modules, auth/, mcp/, combined/, out/
```

## 0. Which bytes were measured

```
mkdir -p ~/.hermes/cache/scratch/m0-workers-provider
cd ~/.hermes/cache/scratch/m0-workers-provider
curl -sS https://registry.npmjs.org/@cloudflare%2fworkers-oauth-provider/-/workers-oauth-provider-1.5.0.tgz -o p.tgz
sha256sum p.tgz
# 5d52acbb06ec65b2996ed9668e872216a08f728afadb4d9ba18302981d50428c
```

`1.5.0` was the `latest` dist-tag at the time. The library docs and `.d.ts` were read from that
tarball, not from the website.

## 1. Harness install

```
mkdir -p ~/.hermes/cache/scratch/m0-workers-provider/harness/{auth/src,mcp/src,combined/src}
cd ~/.hermes/cache/scratch/m0-workers-provider/harness
cat > package.json <<'JSON'
{
  "name": "m0-workers-oauth-harness",
  "private": true,
  "type": "module",
  "devDependencies": {
    "@cloudflare/workers-oauth-provider": "1.5.0",
    "wrangler": "4.176.0"
  }
}
JSON
bun install
```

The root repository lockfile is untouched: this `bun install` writes only
`harness/bun.lock`, which is outside the checkout.

## 2. Materialise the harness from the evidence copies

`R` is the repository root.

```
R=/home/yashindo/Git/Github/zotero-mcp-worker.wt/m2-resource-server
E=$R/docs/planning/evidence/m0
cd ~/.hermes/cache/scratch/m0-workers-provider/harness

cp "$E/m0-workers-auth-server.ts"         auth/src/index.ts
cp "$E/m0-workers-auth.wrangler.jsonc"    auth/wrangler.jsonc
cp "$E/m0-workers-resource-server.ts"     mcp/src/index.ts
cp "$E/m0-workers-resource.wrangler.jsonc" mcp/wrangler.jsonc
cp "$E/m0-workers-combined-server.ts"     combined/src/index.ts
cp "$E/m0-workers-combined.wrangler.jsonc" combined/wrangler.jsonc

# flag variants
cp "$E/m0-workers-nodcr-server.ts"  auth/src/nodcr.ts
cp "$E/m0-workers-nodcr.wrangler.jsonc" auth/wrangler.nodcr.jsonc
cp "$E/m0-workers-cimd-server.ts"   auth/src/cimd.ts
cp "$E/m0-workers-cimd.wrangler.jsonc"  auth/wrangler.cimd.jsonc

# clients and checks
cp "$E/m0-workers-client.mjs"            client.mjs
cp "$E/m0-workers-combined-client.mjs"   combined/run.mjs
cp "$E/m0-workers-persist.mjs"           persist.mjs
cp "$E/m0-workers-check-refresh.mjs"     check-refresh.mjs
cp "$E/m0-workers-check-cold.mjs"        check-cold.mjs
```

## 3. Split roles (the measured topology)

Two `wrangler dev` processes on loopback. The resource Worker's `services` binding connects to
the authorization Worker by name (`m0-auth`) through Wrangler's local dev registry; the log line
`env.AUTH_SERVER (m0-auth) Worker local [connected]` is the proof it attached.

Terminal A:

```
cd ~/.hermes/cache/scratch/m0-workers-provider/harness/auth
../node_modules/.bin/wrangler dev --port 10213 --ip 127.0.0.1
```

Terminal B:

```
cd ~/.hermes/cache/scratch/m0-workers-provider/harness/mcp
../node_modules/.bin/wrangler dev --port 10214 --ip 127.0.0.1
```

Then, from `harness/`:

```
NO_PROXY=127.0.0.1,localhost,::1 bun client.mjs
```

It writes `out/transcript.jsonl`, `out/tokens.local.json` (raw bearer strings; never copied into
the repository) and the per-topic `out/*.json` files. The run waits 65 s for the 60 s access
token to expire, so it takes about 70 s.

## 4. Persistence and cold KV

With both Workers running:

```
cd ~/.hermes/cache/scratch/m0-workers-provider/harness
NO_PROXY=127.0.0.1,localhost,::1 bun persist.mjs   # mint, save to out/persist.local.json, validate
```

Stop the authorization Worker (Ctrl-C in terminal A) and start the same command again. Then:

```
NO_PROXY=127.0.0.1,localhost,::1 bun check-refresh.mjs
```

Cold state: stop the authorization Worker, `rm -rf auth/.wrangler`, start it again, then:

```
NO_PROXY=127.0.0.1,localhost,::1 bun check-cold.mjs
```

## 5. Registration and CIMD variants

```
cd ~/.hermes/cache/scratch/m0-workers-provider/harness/auth
../node_modules/.bin/wrangler dev -c wrangler.nodcr.jsonc --port 10216 --ip 127.0.0.1
../node_modules/.bin/wrangler dev -c wrangler.cimd.jsonc  --port 10217 --ip 127.0.0.1
```

```
export NO_PROXY=127.0.0.1,localhost,::1
curl -sS  http://127.0.0.1:10216/.well-known/oauth-authorization-server | jq .
curl -sS -i -X POST http://127.0.0.1:10216/oauth/register \
  -H 'content-type: application/json' \
  -d '{"redirect_uris":["https://client.example.invalid/cb"],"token_endpoint_auth_method":"none"}'

curl -sS  http://127.0.0.1:10217/.well-known/oauth-authorization-server | jq .
curl -sS -i "http://127.0.0.1:10217/authorize?response_type=code&client_id=https%3A%2F%2F127.0.0.1%3A9%2Foauth%2Fclient.json&redirect_uri=https%3A%2F%2Fclient.example.invalid%2Fcb&scope=zotero.read&code_challenge=$(printf 'x%.0s' {1..43})&code_challenge_method=S256&resource=http%3A%2F%2F127.0.0.1%3A10214%2Fmcp"
```

## 6. One Worker in both roles

Terminal C:

```
cd ~/.hermes/cache/scratch/m0-workers-provider/harness/combined
../node_modules/.bin/wrangler dev --port 10215 --ip 127.0.0.1
```

```
cd ~/.hermes/cache/scratch/m0-workers-provider/harness/combined
NO_PROXY=127.0.0.1,localhost,::1 bun run.mjs
```

The combined Worker's discovery, DCR, authorize, token, and protected call are in
`out/combined-transcript.jsonl`.

## 7. Note on the proxy

Outbound `curl` and `fetch` on this host go through an intercepting proxy that also answers for
loopback. Every client script sets `NO_PROXY=127.0.0.1,localhost,::1` itself; the `curl`
invocations above need it in the environment.
