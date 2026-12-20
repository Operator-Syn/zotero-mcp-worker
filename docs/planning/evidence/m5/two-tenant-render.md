# M5 — two tenants rendering at once, as measured

**Where:** a local Worker under workerd (`bun run check`'s runtime), driven from `apps/mcp` on Eidolon.
**How:** `apps/mcp/tests/two-tenant-render.test.ts`, which sends four renders through the real dispatch
path (`worker.fetch` → `continueWithTenant` → `RENDERGATE` → `RENDER_QUEUE` → the tool handler) for two
tenants at the same moment.
**Who:** Gil, 2026-12-21.
**Why recorded:** M5 asks for "a two-tenant concurrent render that neither starves nor interleaves". The
queue is built and unit-tested; this is the run that shows what it does with two tenants in it.

Everything below is copied from runs, not reconstructed. Two runs are shown because one is an anecdote.

## What this does not prove

Stated first, because the numbers are only worth what their limits say:

- **The renderer is a stub.** It sleeps 120 ms instead of running poppler for up to 90 s, and returns a
  1×1 PNG. What is measured is **this Worker's scheduling**, not the renderer's throughput or memory.
- **The upstream Zotero is a stub** answering one attachment record and one file per tenant.
- **No real renderer token exists on this machine**, so an end-to-end run against
  `pdf-render.yashindo.syn-forge.com` was not possible without either reading a production secret back
  (Worker secrets cannot be read) or standing up the container. The concurrency question does not need
  it: the single-flight renderer is why the queue is written the way it is, not something the queue
  proves.
- **Four requests, not a load test.** This shows the property holds at the queue's own per-tenant width
  (two waiters each). It says nothing about sustained load, which is #40's question and was answered
  separately (per-replica concurrency stays 1).

## Run 1

```
tenant    attachment pages status  start →     end   keys
tenant-a  ATTAAAA1 1     200       29ms →  287ms   2
tenant-a  ATTAAAA1 3     200       30ms →  424ms   2
tenant-b  ATTBBBB2 5     200       30ms →  560ms   2
tenant-b  ATTBBBB2 7     200       30ms →  690ms   2

renders served: 4, max renders in flight at once: 1
  tenant-a  pages 1  held the host  124ms →  245ms
  tenant-a  pages 3  held the host  268ms →  389ms
  tenant-b  pages 5  held the host  452ms →  573ms
  tenant-b  pages 7  held the host  623ms →  744ms
```

## Run 2

```
tenant    attachment pages status  start →     end   keys
tenant-a  ATTAAAA1 1     200       19ms →  212ms   2
tenant-a  ATTAAAA1 3     200       20ms →  347ms   2
tenant-b  ATTBBBB2 5     200       20ms →  482ms   2
tenant-b  ATTBBBB2 7     200       20ms →  612ms   2

renders served: 4, max renders in flight at once: 1
```

## What the numbers say

| Question M5 asks | Measurement |
| --- | --- |
| Does either tenant starve? | No. All four requests answered `200`, each with its page stored and named. The last one waited ~690 ms of a 15-second budget. |
| Do their pages interleave? | No. Every page came back under its own tenant's attachment (`ATTAAAA1` for tenant-a, `ATTBBBB2` for tenant-b), and **two renders were never on the host at once** (`max renders in flight: 1`), so two tenants' pages cannot be produced concurrently even in principle. |
| Is the cost real, or was the cache answering? | Four **distinct** pages were requested and four renders were served — `new Set(pages)` is 4. Four identical requests would have rendered once and served the rest from R2, which is why the test asks for a different page each time. |
| Whose turn is it? | FIFO by arrival. tenant-a's two arrived first and were served first; tenant-b followed. That is the queue's rule, not a defect: earlier work is not displaced by later work. |

The serialized total (≈690 ms for four 120 ms renders) is the expected shape, and the test asserts it as
a floor (`>= 4 × 120 ms − 40`): if two renders ever ran at once the total would drop below it.

## Two facts discovered while measuring, both now written into the test

1. **A repeated page request does not render.** A page already stored at the requested dpi is served from
   R2, so a first attempt at this measurement with three identical requests per tenant produced one
   render and five cache hits — which would have "proved" concurrency with almost no renders in it.
2. **Two waiters per tenant is the design.** A third concurrent render from one tenant is refused
   `render_queue_full` — correctly, so one tenant cannot fill the queue — so the measurement runs at the
   widest width the queue admits and requires no refusal there.

## Why the test is committed rather than just this note

The note records one afternoon; the test keeps the property. It fails if the queue is ever changed to
lease the host twice, to answer cache hits with a different page, or to mix one tenant's stored object
under another tenant's attachment.

## Reproducing

```
cd apps/mcp && bunx vitest run tests/two-tenant-render.test.ts --reporter=verbose --silent=false
```

The timings vary by run (workerd's scheduling, not the code); the `max renders in flight` line and the
per-tenant key assertions do not.
