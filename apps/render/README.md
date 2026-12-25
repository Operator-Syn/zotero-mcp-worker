# apps/render — the PDF page renderer

A Cloudflare Worker cannot run poppler. This is the smallest service that can: it takes a PDF and a page list, and returns PNGs. `zotero_pdf_pages` in the MCP Worker is the only caller, but nothing in here knows about Zotero or Eisora — clone it, set a token, and it renders for anything that can speak multipart.

One container. No database, no volume, no state: a render in, a render out.

## Run it

```sh
cd apps/render
openssl rand -hex 32 > .render-token
chmod 600 .render-token
docker compose up -d --build
curl -s localhost:10120/health          # {"ok":true}
```

Then put a TLS terminator in front of `127.0.0.1:10120` — nginx, Caddy, anything that terminates a certificate. The Worker will not call a plain-HTTP endpoint.

## Wire it to the Worker

Two values, and they are different kinds of thing:

| Where                                              | Name           | Kind   | Value                                      |
| -------------------------------------------------- | -------------- | ------ | ------------------------------------------ |
| [`apps/mcp/wrangler.jsonc`](../mcp/wrangler.jsonc) | `RENDER_URL`   | var    | the service's https URL, no trailing slash |
| the Workers secret store                           | `RENDER_TOKEN` | secret | the same string as `.render-token`         |

```sh
cd apps/mcp
bunx wrangler secret put RENDER_TOKEN
cd ../..
bun run deploy
```

`packages/mcp-core/src/render.ts` is the client: it POSTs the bytes it already fetched from Zotero, and relays a 4xx, reports a dead connection or 504 as "rendering unavailable" and never retries, and calls a 401 a deployment fault — which is what a mismatched token looks like.

If you run the renderer next to the Worker only in development, point `RENDER_URL` at your local service and start both.

## API

| Call           | Auth                       | Result                                                                           |
| -------------- | -------------------------- | -------------------------------------------------------------------------------- |
| `GET /health`  | none                       | `{"ok":true}`                                                                    |
| `POST /render` | `X-Render-Token: <secret>` | `{"pageCount":N,"rendered":[{"page":1,"width":W,"height":H,"pngBase64":"..."}]}` |

Multipart fields on `/render`: `file` (required), `pages` (`first`, or a comma-separated 1-based list of at most 5, default `first`), `dpi` (36–150, default 120).

Refusals, all of them leaving nothing behind: `401` bad or missing token · `415` not a PDF by magic bytes · `413` body over 50 MB · `400` more than five pages, a page out of range, an unreadable PDF or a bad argument · `504` a render past the 60-second budget. There is no empty success.

## How it spends the host

Requests are serialised by an in-process semaphore (`RENDER_SLOT`), so a burst queues instead of running two renders at once. The pages _inside_ one request are independent processes and run side by side, up to `RENDER_PAGE_CONCURRENCY` at a time — default 5, the per-request maximum. Set it lower in `compose.yaml` (`environment: [RENDER_PAGE_CONCURRENCY=2]`) if the host needs its cores back.

Measured on a 6-core shared box, a 302 KB 14-page article at 120 dpi:

|                       | One at a time | Five at once               |
| --------------------- | ------------- | -------------------------- |
| 5 pages               | 4.71 s        | **1.26 s**                 |
| Peak container memory | 100 MB        | 228 MB of the 512 MB bound |

A page costs about 0.93 s and about one core, whatever else is going on, so the memory bound and the page concurrency are what decide how many renders this box can take. The 512 MB and 192 MB `/tmp` bounds exist for the hostile-PDF case, not the normal one: a PDF that is a decompression bomb should die inside the container rather than take the host with it.

## Update, and roll back

```sh
cd apps/render
docker compose config --quiet
docker compose build && docker compose up -d
docker inspect -f '{{.RestartCount}} {{.Config.Image}}' pdf-render
curl -s localhost:10120/health
```

Rollback is the previous tag: change `image:` in [`compose.yaml`](compose.yaml) back and `docker compose up -d`. Keep the old image on the host — do not prune images on a box that is running anything else.

## What this service deliberately does not do

No OCR, no text extraction, no storage, no caching, no retries, no authentication beyond one shared token. Caching lives in the Worker (R2, per page); retries and rate limiting live there too, because that is where the tenant is known. Adding any of it here would mean two places deciding the same thing.

## Known gaps

- The `pip install` in the [`Dockerfile`](Dockerfile) is unpinned, so a rebuild today can resolve different `fastapi`/`uvicorn` versions than the image last tested. Pinning them is worth doing and worth re-measuring.
- There is no test harness in this repository for the Python app; [`tests/README.md`](tests/README.md) says what covers the contract instead.
