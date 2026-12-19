# M0, closed as written: the composed stack

The dispatched M0 run measured the two load-bearing claims against a bare `node` process, because it found no Docker on this host and reported that limitation in `m0-report.md`. That limitation was half wrong, and this record closes the gap the milestone actually asked for: **"stand up `node-oidc-provider` in a composed stack with Postgres, bound to loopback only."**

## Correction to `m0-report.md`

That report says "No Docker, no Postgres." Both statements are inaccurate about the environment:

- This workstation has **Podman 6.2.1** with `podman compose` (delegating to docker-compose 5.7.0) and `podman-compose` 1.6.0. There is no `docker` binary, but a container runtime is present.
- The VPS `node1` runs **Docker 29.8.1 with Compose 5.5.1**, and twelve compose stacks.

The run's *measurements* stand — they describe the provider's behaviour, which does not depend on how the process was launched. Its *environment claim* does not, and is superseded by this file.

## What was run

A two-service compose file at `~/.hermes/cache/scratch/identity-compose/compose.yaml`, written runtime-neutral:

- `identity` — `localhost/identity-spike:0.1.0`, built from `node:22-alpine`, running `oidc-provider@9.16.2` with the same configuration the run used (`registration`, `resourceIndicators`, `clientIdMetadataDocument` ack `draft-03`, S256-only PKCE).
- `db` — `docker.io/library/postgres:17-alpine`, healthcheck-gated `depends_on`, named volume.
- Both bound to `127.0.0.1:10233` only, `mem_limit 256m` each, log rotation.

Executed under **Podman**: both containers reached `healthy`; the provider logged `db: reachable`, so the database is live rather than decorative — the process exits non-zero and the container restarts if Postgres is unreachable.

## Results

| Claim | Result | Evidence |
| --- | --- | --- |
| Discovery from the composed stack advertises registration and PKCE | `registration_endpoint: http://127.0.0.1:10233/reg`, `client_id_metadata_document_supported: true`, `code_challenge_methods_supported: ["S256"]` | `m0-composed-discovery.json` (HTTP 200, 1,366 bytes, saved verbatim) |
| Two resources produce two audiences, inside the containers | exactly two distinct `aud` values: `https://zotero-mcp.syn-forge.com/mcp` and `https://example.invalid/mcp` | `m0-composed-flow.jsonl` |
| A code for one resource cannot be redeemed for another | `cross-resource-redeem` → HTTP **400**, `invalid_target`, no token issued | `m0-composed-flow.jsonl` |
| The whole flow completes | 44 steps, exit 0 | `m0-composed-flow.jsonl` |

## Docker parity

The same four files were copied to the VPS and rendered by Docker: `docker compose config -q` → exit 0, with `mem_limit: "268435456"`, `condition: service_healthy`, the `ISSUER` value and the `10233` loopback publication all preserved. **Parsing is all that was proven on Docker** — the containers only ever ran under Podman. Deploying the stack to `node1` is M2's action, not a check, and it was not taken.

## What this does not prove

- **The Postgres adapter is not wired.** `oidc-provider` is still using its development in-memory adapter, which the provider itself warns about at startup. State does not survive a restart and is not shared between processes. That is M2 work, and the reason the database is present here is to prove the stack shape, not storage.
- **Nothing is hardened.** `devInteractions` is on, the signing keys are the development ones, and the cookie key is a placeholder. This is a spike container, not a deployment.
- **No TLS**, no external hostname, no Google sign-in. Those belong to M2.
- **CIMD remains unexercised** — still advertised, still `ack: draft-03`, still `COULD NOT DETERMINE` in F1.

## Reproduce

```
cd ~/.hermes/cache/scratch/identity-compose
systemctl --user start podman.socket          # podman compose needs the API socket
podman compose up -d --build
curl -sS http://127.0.0.1:10233/.well-known/openid-configuration
ISSUER=http://127.0.0.1:10233 bun flow.mjs    # the flow uses Bun APIs, not node
podman compose down -v
systemctl --user stop podman.socket           # restore
```
