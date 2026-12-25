# apps/n8n

The n8n stack behind Eisora's Ko-fi email. Ko-fi's webhook lands on `kofi-001-webhook-intake`,
which parses the delivery, writes an `intake` row recording what the payload claims about itself,
and only then calls `kofi-010-donation-email` as a sub-workflow. That workflow forwards each
delivery to the MCP Worker so the payment is recorded, asks the Worker's durable claim state to
claim the one send (a first delivery or a Ko-fi retry), fetches the redeem code for the pending
payment, and emails the donor a claim notice through Gmail. The state lives on the Worker's `kofi_donations`
row (migration `0026`), never in n8n. The donor redeems the code on the dashboard; the email-claim
fallback was removed by issue #315.

- `workflows/kofi-001-webhook-intake/` — the webhook receiver: parse, first-step intake log, sub-workflow handoff, HTTP answer. Its README.
- `workflows/kofi-010-donation-email/` — the forward/claim/email sub-workflow, and its README.
- `compose.yaml` — n8n in regular mode (not queue), PostgreSQL 18, on loopback port 5690; no Redis
  and no worker container. Regular mode is what lets the save policy remove the run at completion;
  the queue-mode worker persisted webhook execution data despite the policy.
- `infra/nginx/eisora-n8n.conf` — the host's only public door: `POST /webhook/kofi`; the editor,
  REST API and OAuth callback are NetBird-only.
- `infra/postgres/01-workflow-log.sql` — the `workflow_log` table every workflow writes to (the
  stack's durable logging; see both workflow READMEs).
- `scripts/workflows.sh` — check, import, export, run and status.
- `docs/operations/01-deployment.md` — the host steps, the Gmail credential, the Ko-fi webhook URL.
- `AGENTS.md` — the map and the invariants.

```sh
./scripts/workflows.sh check    # pinned instance settings, node references, layout, Code-node lint
./scripts/workflows.sh import   # every workflows/*/workflow.json -> n8n
./scripts/workflows.sh export   # running n8n -> each workflow directory
./scripts/workflows.sh status   # is each workflow armed?
```

Not a bun workspace: it has no `package.json`, no lockfile of its own and no dependency of its own
(it uses the repository root's Biome). `bun run check` runs the root's map, link and marker checks
over this directory, plus `check:n8n` for the four checks above.
