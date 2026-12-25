# Run it with Docker Compose

The self-hosted server ships as two container images on GitHub Container Registry, with a compose file and an env
template attached to each GitHub Release:

| Image                                  | What it is                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `ghcr.io/operator-syn/eisora-mcp`      | The single-user MCP server on Bun, from `apps/selfhost`                    |
| `ghcr.io/operator-syn/eisora-renderer` | The optional PDF page renderer, [`apps/render`](../../../render/README.md) |

Both images are built for `linux/amd64` and `linux/arm64`. Their tag is the Git version tag (`v0.1.0` for tag
`v0.1.0`); there is no `latest`. The images are published **only when a version tag is pushed**; a merge to `main`
builds nothing and publishes nothing.

**The images are public.** `docker pull` works without signing in to GitHub: both packages inherit the visibility of
this public repository. No `docker login` is needed.

## 1. Get the compose file and env template

Download `compose.yaml` and `.env.example` from the
[Releases](https://github.com/Operator-Syn/zotero-mcp-worker/releases) page for the version you want. The Release's
copies are pinned to that version: the compose file's `IMAGE_TAG` default and the template's `IMAGE_TAG` both name the
tag of the Release. (The same two files live at the repository root if you cloned it.) GitHub saves the dot-leading
name with a prefix, as `default.env.example`; rename it back (`mv default.env.example .env.example`) or copy it
straight to `.env` in step 3.

## 2. Pull the images

```bash
docker pull ghcr.io/operator-syn/eisora-mcp:v0.1.0
docker pull ghcr.io/operator-syn/eisora-renderer:v0.1.0   # only if you want page rendering
```

## 3. Fill in `.env`

```bash
cp .env.example .env
openssl rand -hex 32
```

Put the generated value in `MCP_AUTH_TOKEN`, and a Zotero Web API key from
<https://www.zotero.org/settings/keys> in `ZOTERO_API_KEY`. The template's values are documented in
[../configuration/01-environment.md](../configuration/01-environment.md), including the distribution's `PORT`,
`STORE_DIR` and `IMAGE_TAG`; in short:

- `ZOTERO_WRITE_ENABLED` stays `false` unless you want the eight write tools, and only the exact word `true` turns them
  on.
- `PORT` is published on `127.0.0.1` only; a local agent talks to `localhost`, and a reverse proxy on this host reaches
  it there too.
- `ALLOWED_HOSTS` takes extra host names besides `localhost`, comma separated, with no scheme or port. Set the public
  name when a reverse proxy is in front; the proxy must preserve the `Host` header (`X-Forwarded-Host` is not read).
- `STORE_DIR` is the path inside the container where PDF copies live (deleted after 7 days). The compose file mounts a
  named volume there.
- `RENDER_TOKEN` is the optional renderer's shared secret; leave it empty to run without page rendering.
- `IMAGE_TAG` is the image version to run; the Release's `.env.example` already names the Release tag.

The compose file also forwards the optional server variables (`MAX_BODY_BYTES`, `DEFAULT_STYLE`, `ZOTERO_LIBRARY_TYPE`,
`ZOTERO_LIBRARY_ID`, `ZOTERO_USER_ID`, `ZOTERO_MAX_CONCURRENCY`) from `.env` when set; they are documented in
[../../README.md](../../README.md#configuration). `BIND_ADDRESS` stays fixed at `0.0.0.0` in the compose file: the
published port reaches the container from outside its loopback.

## 4. Start it

```bash
docker compose up -d
docker compose ps
curl -s http://127.0.0.1:8765/health      # {"ok":true}
```

The image runs as the unprivileged `bun` user and carries the server, the MCP core and the AGPL `LICENSE` only: none
of the hosted apps' code (`apps/mcp`, `apps/auth`, `apps/dashboard`, `apps/landing`) or `packages/core` is in it. Its
health check probes `/health` without a token.

## 5. First tool call

```bash
set -a; . ./.env; set +a
curl -s http://127.0.0.1:8765/mcp \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The answer lists the same twenty tools as the hosted service.

## 6. Connect an assistant

**Local agents are the default path.** The server listens on loopback and takes one bearer token; these three connect
straight to it with no domain, no HTTPS and no Google setup. The URL is `http://127.0.0.1:8765/mcp` and the credential is
`Authorization: Bearer <MCP_AUTH_TOKEN>`.

- **Claude Code** (`claude mcp add`, verified against its MCP docs, December 2026):

  ```bash
  claude mcp add --transport http eisora http://127.0.0.1:8765/mcp \
    --header "Authorization: Bearer $MCP_AUTH_TOKEN"
  ```

- **Codex** (`~/.codex/config.toml`; the CLI, IDE extension and desktop app share it, and `bearer_token_env_var` names
  a variable in the shell Codex runs in):

  ```toml
  [mcp_servers.eisora]
  url = "http://127.0.0.1:8765/mcp"
  bearer_token_env_var = "MCP_AUTH_TOKEN"
  ```

- **Hermes** (the CLI writes the config; `${MCP_AUTH_TOKEN}` is resolved from the profile `.env`, so the secret stays
  out of `config.yaml`; the same `MCP_AUTH_TOKEN` must be set in that profile `.env` — `~/.hermes/.env` for the default
  profile — not only in the compose `.env`, because the header fails to resolve without it):

  ```bash
  hermes config set mcp_servers.eisora.url http://127.0.0.1:8765/mcp
  hermes config set mcp_servers.eisora.headers.Authorization 'Bearer ${MCP_AUTH_TOKEN}'
  hermes mcp test eisora
  ```

**Web connectors need the sign-in path.** The custom-connector screens of **claude.ai** and **ChatGPT** connect from
the vendor's servers, not from your machine, so they cannot reach `localhost` and do not accept a static bearer
header typed into their UI. They need a public HTTPS address and the built-in Google sign-in: set `MCP_AUTH_MODE` to
`oauth` (or `both`), plus `PUBLIC_BASE_URL`, the Google client and a non-empty `OAUTH_ALLOWED_EMAILS`, behind a
reverse proxy that preserves `Host`. The operator guide is
[../sign-in/01-connect-claude-and-chatgpt.md](../sign-in/01-connect-claude-and-chatgpt.md); the design and its
refusals are in [../security/02-oauth.md](../security/02-oauth.md).

## Optional: the page renderer

`zotero_pdf_pages` posts a PDF to the renderer. The renderer is a compose profile, so `docker compose up -d` above
starts only the MCP server.

```bash
openssl rand -hex 32                                   # put this in RENDER_TOKEN in .env
docker compose --profile renderer up -d
```

With `RENDER_TOKEN` set, the compose file gives the server `RENDER_URL=http://renderer:8000` and the same token, and the
renderer answers only on the compose network (no published port). It runs read-only with a 512 MB memory bound, 256
PIDs and all capabilities dropped, as `apps/render/AGENTS.md` requires. Without `RENDER_TOKEN` the renderer stays
unconfigured and only that one tool is affected; the other nineteen keep working. Leave the token empty unless you
start the profile, because the server refuses to start with `RENDER_URL` set and `RENDER_TOKEN` missing. The renderer
speaks plain HTTP on the private compose network; the token travels in `X-Render-Token` (see
[../rendering/01-renderer.md](../rendering/01-renderer.md)).

## Update and roll back

Change `IMAGE_TAG` in `.env` to the version you want, then:

```bash
docker compose pull
docker compose up -d
docker compose ps
curl -s http://127.0.0.1:8765/health
```

Rolling back is the previous tag: put it in `IMAGE_TAG`, pull, and bring the stack up again.

## Publishing, for the record

`.github/workflows/images.yml` builds and pushes both images only on a semantic-version tag push
(`v<major>.<minor>.<patch>`, e.g. `v0.1.0`; a manual dispatch publishes to the single `test` tag and creates no
Release). The publish and release jobs repeat the check as a runtime regex guard, so a non-version tag fails instead of
publishing or releasing. The tag push also creates the GitHub Release carrying the version-pinned `compose.yaml` and
`.env.example`. A pull request builds both images for `linux/amd64` without pushing and greps the server image to
prove no hosted business code is in it. The packages are public — they inherit this public repository's visibility,
and an unauthenticated `docker pull ghcr.io/operator-syn/eisora-mcp:v0.1.0` on 2026-12-25 confirmed it.

Read next: [../configuration/01-environment.md](../configuration/01-environment.md) ·
[../security/01-request-path.md](../security/01-request-path.md) ·
[../storage/01-object-store.md](../storage/01-object-store.md) ·
[../../README.md](../../README.md)
