# Workflows: authoring, versioning, running

Status: first workflow implemented (`kofi-010-donation-email`). Written for n8n 2.44.5.
Paths here are relative to `apps/n8n`.

## Naming

`<category>-<NNN>-<descriptive-name>`, e.g. `kofi-010-donation-email`.

- **category** — what the workflow does: `kofi`, `notify`, `sync`.
- **NNN** — zero-padded priority for sort order. Numbering **restarts per category**; within a
  category the numbers are unique and express intended run order.
- **descriptive-name** — kebab-case, says what it produces rather than what it reads.

The n8n workflow name is **identical** to the directory name, so `workflows.sh run` takes the
folder name verbatim and a `$('Node')` reference, a DB row and a directory all agree. Environment
variables follow the same tag: `<CATEGORY>_<NNN>_<SETTING>` (`KOFI_010_WORKER_URL`), which keeps
them traceable to the directory and unique across workflows sharing one container namespace.

## Git is the source of truth, not the n8n volume

One directory per workflow:

```text
workflows/
  kofi-010-donation-email/
    workflow.json     definition (source of truth)
    .env.example      committed template for this workflow's settings
    .env              local values, gitignored
    README.md         purpose, boundary, how to run
```

`workflow.json` is a fixed name so tooling can glob `workflows/*/workflow.json`. Editing in the
browser UI is fine, but export and commit afterwards, or the change exists only in a Docker volume.

```sh
./scripts/workflows.sh import              # every workflows/*/workflow.json -> n8n
./scripts/workflows.sh export              # running n8n -> each workflow directory
./scripts/workflows.sh run kofi-010-donation-email
```

Rules that keep the two sides from diverging:

- Each JSON file carries its own `id`. Without it, import creates a duplicate workflow instead of
  updating the existing one; `import` prints the database count so a duplicate is visible
  immediately.
- Never edit the same workflow in the UI and in the JSON at once. The last import wins, silently.
- Import deactivates every workflow it touches and cannot re-arm it: republish from the UI after
  an import, and check with `./scripts/workflows.sh status`.

## Code lives in files, not in the JSON

A JSON string cannot contain a real newline, so a Code node body in `workflow.json` becomes one
escaped line with `\n` throughout. So the manifest holds a marker and the code sits beside it:

```text
workflows/kofi-010-donation-email/
  workflow.json            "jsCode": "@file:code/parse-delivery.js"
  code/parse-delivery.js      the node body, readable
```

| command                                   | what it does                                       |
| ----------------------------------------- | -------------------------------------------------- |
| `./scripts/workflow_files.py build <dir>` | render markers into JSON (stdout, or `--out file`) |
| `./scripts/workflow_files.py split <dir>` | extract code/SQL strings into `code/` and `sql/`   |

`import` builds first and imports the rendered file, so **n8n only ever receives generated JSON**;
`export` splits whatever came back, so a UI edit lands in the code files rather than in an escaped
line. The reference checker expands markers too, which is how `$('Node Name')` typos inside
`code/*.js` are still caught before import.

## Workflow configuration belongs to the workflow

The root `.env` configures the **stack**: images, ports, secrets, timezone, worker concurrency. A
workflow's own settings live next to it and reach the container through Compose's `env_file`,
declared once as an anchor and shared by both executing services. Name variables
`<CATEGORY>_<NNN>_<SETTING>`: all injected files share one container namespace. A workflow's own
`.env` is gitignored and may carry a shared secret such as `KOFI_010_CODE_TOKEN`; only its
`.env.example` with a placeholder is tracked.

## Checks before import

`./scripts/workflows.sh check` runs four gates, all cheap, all about failures invisible at runtime:

- `check-instance-env.py` — the pinned n8n settings have not drifted and are workable;
- `check-workflow-refs.py` — every `$('Name')` resolves, connections point at real nodes and real
  outputs, and a workflow has an `id`;
- `check-workflow-layout.py` — every workflow has a README, an `.env.example` when it reads env,
  and names every credential it declares;
- `check-js-lint.py` — Biome (the repository root's config and binary) on the Code-node bodies as
  n8n runs them (wrapped, so top-level `return` and `await` parse). The root `biome.json` excludes
  `apps/n8n/workflows`: the raw files do not parse outside n8n's wrapper, and this check is the gate.

`import` runs all four and refuses on any failure.

## Why commands run in a throwaway container

`n8n execute` and `n8n import:workflow` cannot run inside the live `n8n` service: the task broker
already holds port 5679, so the CLI exits with "port already in use". The helper script starts a
one-off container on the same volumes and network instead, with `N8N_RUNNERS_ENABLED=false`.
