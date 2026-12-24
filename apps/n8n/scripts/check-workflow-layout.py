#!/usr/bin/env python3
"""Fail when a workflow directory is missing something it needs to be deployable by someone else.

Five rules, each learned from a real mistake in this repository:

1. **Every workflow directory has a README.md.** A workflow is a service; a bare `workflow.json`
   with an encrypted credential requirement and no document is not deployable by anyone but its
   author. Persist shipped without one while its prerequisite — a Postgres credential named
   `Mnemora DB` — was written down nowhere.

2. **A workflow that reads environment variables has an `.env.example`.** The collector is
   configured entirely through `.env`; without the example, a fresh host has to read the Code node
   to discover nine variables. Conversely, persist reads none and deliberately has no `.env.example`
   — its connection is a credential, not configuration. The check enforces the rule, not the file.

3. **A workflow that declares a credential says which one in its README.** Credentials are the one
   prerequisite that a fresh clone cannot infer: they are encrypted with `N8N_ENCRYPTION_KEY` and
   cannot be recovered from the repository.

4. **Every workflow owns its logging.** n8n's execution storage is off by design (raw deliveries can
   carry secrets, failures expire, `console.error` only reaches container logs), so a workflow must
   insert at least one row into `workflow_log` from a Postgres "Log …"
   node, the stack's `infra/postgres/01-workflow-log.sql` must exist, and every `Respond to Webhook`
   node must be fed by a logging node — the response only goes out after the terminal outcome is
   recorded. A workflow with no log sink fails this check.

5. **n8n's own execution storage stays off, and log parameters stay clean.** The raw Ko-fi delivery
   carries `verification_token` and the donor's address, and the rendered email carries a live redeem
   code; n8n execution data must not retain any of them. Every workflow sets
   `saveDataSuccessExecution`/`saveDataErrorExecution` to `none`, `saveManualExecutions` and
   `saveExecutionProgress` to false, and no Postgres `workflow_log` node reads `verification_token`,
   `from_name` or a bare `code` (log `codeStatus`/`codeError` instead). The stack pins the same
   save settings off in `compose.yaml` via `check-instance-env.py`.

   ./scripts/check-workflow-layout.py
Exit 0 when every workflow directory is complete, 1 otherwise.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENV_USAGE = re.compile(r"\$env\b")
# A workflow Log node's query parameters must never read the Ko-fi verification token, the donor
# name, or the redeem code (codeStatus/codeError are fine: the \b keeps them out).
SECRET_IN_LOG = re.compile(r"verification_token|\bfrom_name\b|\bcode\b")


def check_dir(path: Path):
    problems = []
    wf_path = path / "workflow.json"
    if not wf_path.exists():
        problems.append("missing workflow.json")
        return problems
    try:
        wf = json.loads(wf_path.read_text())
    except json.JSONDecodeError as e:
        problems.append(f"workflow.json is invalid JSON: {e}")
        return problems

    readme = path / "README.md"
    if not readme.exists():
        problems.append("missing README.md — a workflow without one is deployable only by its author")
        readme_text = ""
    else:
        readme_text = readme.read_text()

    if ENV_USAGE.search(wf_path.read_text()) and not (path / ".env.example").exists():
        problems.append(
            "reads environment variables but has no .env.example — a fresh host cannot discover "
            "the required settings"
        )

    # Credential declarations must be named somewhere a human reads. What matters is the
    # credential's *name* — the string someone has to type when creating it — not the node's
    # internal type key.
    declared = set()
    for node in wf.get("nodes", []):
        for slot in (node.get("credentials") or {}).values():
            name = (slot or {}).get("name")
            if name:
                declared.add(name)
    lower = readme_text.lower()
    for cred_name in sorted(declared):
        if cred_name.lower() not in lower:
            problems.append(
                f"declares a '{cred_name}' credential but the README never names it — "
                f"credentials cannot be recovered from the repository"
            )

    # Workflow-owned logging: at least one Postgres node must insert into workflow_log, and every
    # Respond to Webhook node must have a logging node as its only predecessor.
    nodes = wf.get("nodes", [])
    log_nodes = set()
    for node in nodes:
        if node.get("type") != "n8n-nodes-base.postgres":
            continue
        query = ((node.get("parameters") or {}).get("query")) or ""
        if isinstance(query, str) and query.startswith("@file:"):
            query_path = path / query[len("@file:") :]
            query = query_path.read_text() if query_path.exists() else ""
        if "workflow_log" in query:
            log_nodes.add(node.get("name"))
    if not log_nodes:
        problems.append(
            "no workflow-owned log sink — add a Postgres node that inserts into workflow_log "
            "so failures are diagnosable without n8n execution storage"
        )
    elif not (ROOT / "infra" / "postgres" / "01-workflow-log.sql").exists():
        problems.append("missing infra/postgres/01-workflow-log.sql for the workflow_log table")
    connections = wf.get("connections", {})
    incoming = {}
    for src, classes in connections.items():
        for branch in classes.get("main") or []:
            for conn in branch or []:
                incoming.setdefault(conn.get("node"), set()).add(src)
    for node in nodes:
        if node.get("type") != "n8n-nodes-base.respondToWebhook":
            continue
        sources = incoming.get(node.get("name"), set())
        if not sources or any(src not in log_nodes for src in sources):
            problems.append(
                f"'{node.get('name')}' responds without first writing a workflow_log row — "
                f"every terminal branch must pass through a Log … node"
            )

    # Rule 5: n8n execution storage must stay off (the raw delivery carries verification_token and
    # the donor address, and the email carries a live code), and no Log node may read those fields.
    settings = wf.get("settings") or {}
    for key in ("saveDataSuccessExecution", "saveDataErrorExecution"):
        if settings.get(key) != "none":
            problems.append(
                f"workflow settings {key} must be 'none' — n8n execution storage would retain the "
                f"raw webhook body and the redeem code; workflow_log owns diagnostics"
            )
    for key in ("saveManualExecutions", "saveExecutionProgress"):
        if settings.get(key) is not False:
            problems.append(
                f"workflow settings {key} must be false — n8n execution storage would retain "
                f"payloads on manual runs or progress snapshots"
            )
    for node in nodes:
        if node.get("name") not in log_nodes:
            continue
        params = json.dumps(node.get("parameters") or {})
        match = SECRET_IN_LOG.search(params)
        if match:
            problems.append(
                f"Log node '{node.get('name')}' reads the secret field '{match.group(0)}' — "
                f"workflow_log must never carry the token, donor name or redeem code; log "
                f"codeStatus/codeError instead"
            )
    return problems


def main():
    dirs = sorted(p for p in (ROOT / "workflows").iterdir() if p.is_dir())
    if not dirs:
        print("check-workflow-layout: no workflow directories found", file=sys.stderr)
        return 1
    failed = 0
    for d in dirs:
        problems = check_dir(d)
        rel = d.relative_to(ROOT)
        if problems:
            failed += 1
            print(f"FAIL {rel}")
            for p in problems:
                print(f"  - {p}")
        else:
            print(f"ok   {rel}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
