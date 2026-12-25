# apps/render — rules this service enforces

This is not a bun workspace and not a Worker: it is one Python service in a container, deployed to a host by hand. It shares no code with the TypeScript workspaces and must not grow a `package.json`. [`README.md`](README.md) is the self-hosting guide; this file is the rules.

The root `AGENTS.md` owns what is true of every app here — a worktree for anything that writes, claims in `.work/`, secrets out of the repository, no hand deploys — and all of it applies to this directory exactly as it does to a Worker.

## Before you change anything

- **The contract belongs to the Worker as much as to this file.** `packages/mcp-core/src/render.ts` sends multipart `file`, `pages` and `dpi` with `X-Render-Token`, and reads `{pageCount, rendered[]}` with each page's `page`, `width`, `height` and `pngBase64`. Change a field, a refusal code or the response shape and the Worker's client changes in the same breath — `apps/mcp/tests/render.test.ts` is what fails if you forget.
- **`MAX_PAGES = 5` is a promise to one caller.** The Worker's tool offers at most five pages per call and the per-tenant gate and queue are sized around that. Raising it here without raising it there changes nothing; raising it there without re-measuring here can exceed the memory bound.
- **The image tag is the version.** There is no package metadata, so `image: pdf-render:<tag>` in [`compose.yaml`](compose.yaml) is the only version anyone can roll back to. Bump it on every rebuild that changes behaviour, and keep the previous image.

## Invariants

- **One render at a time; a request's pages in parallel.** `RENDER_SLOT = asyncio.Semaphore(1)` serialises whole requests — that is what keeps a shared host from running two renders at once, and it is why two simultaneous calls queue rather than overlap. `PAGE_SLOT` bounds the `pdftoppm` processes inside one request, defaulting to the per-request maximum. Never remove either to "gain throughput" without measuring the host first: five parallel pages already want five cores.
- **A missing token is a refusal, never an open door.** No `RENDER_TOKEN` in the environment is `500`, a wrong one is `401`, and the comparison is `secrets.compare_digest`. An unconfigured renderer that renders for anyone is the failure this prevents.
- **Nothing is stored.** No volume, no database, `read_only: true` on the root filesystem, and `/tmp` (a 192 MB tmpfs) is the only writable path. A restart loses nothing because nothing was kept. Adding a cache here would put a second copy of a customer's document somewhere the Worker's retention rule cannot reach.
- **The bounds are the threat model.** 512 MB of memory with no swap, 256 PIDs, 50 MB of body, dpi 36–150, five pages, a 60-second budget shared by the whole request. A hostile PDF is expected; it must die inside the container rather than take the host down with it. Raising a bound is a decision about the host, not a convenience.
- **A page past the budget is killed, not waited for.** Every `pdftoppm` runs under the request's remaining time; on expiry the process is killed and the request answers `504`. There is no partial success: either every requested page comes back or the call fails.
- **No retries and no upstream calls.** This service renders what it is given. Retrying, rate limiting and caching live in the Worker, where the tenant is known — two places deciding the same thing is how they disagree.
- **`uvicorn --workers 1` is load-bearing.** Both semaphores are per process; a second worker would double the render concurrency and halve the memory headroom per render without anyone noticing.

## Verifying a change

There is no test suite in this repository for the Python app — see [`tests/README.md`](tests/README.md) for why and for what covers the contract instead. The change gate is the Worker's: `bun run check` at the repository root, then a rebuild and the smoke in [`README.md`](README.md) against a real PDF, with the health probe, the no-token `401`, a five-page render and the timing checked against the table in the README.
