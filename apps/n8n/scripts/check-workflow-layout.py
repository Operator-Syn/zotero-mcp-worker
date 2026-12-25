#!/usr/bin/env python3
"""Fail when a workflow directory is missing something it needs to be deployable by someone else.

Seven rules, each learned from a real mistake in this repository:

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

4. **Every workflow logs through the one shared logger.** n8n's execution storage is off by design
   (raw deliveries can carry secrets, failures expire, `console.error` only reaches container
   logs), so a workflow must call `kofi-090-workflow-log` at least once from an Execute Workflow node
   with `onError: continueRegularOutput` (a failed or unpublished logger must never change the
   answer), only that workflow owns the Postgres insert into `workflow_log`, the stack's
   `infra/postgres/01-workflow-log.sql` must exist, and every `Respond to Webhook` node must be fed
   by a logging call — the response only goes out after the terminal outcome is recorded. A
   workflow with no logging call fails this check.

5. **n8n's own execution storage stays off, and log parameters stay clean.** The raw Ko-fi delivery
   carries `verification_token` and the donor's address, and the rendered email carries a live redeem
   code; n8n execution data must not retain any of them. Every workflow sets
   `saveDataSuccessExecution`/`saveDataErrorExecution` to `none`, `saveManualExecutions` and
   `saveExecutionProgress` to false, and no logging call or the Code node building its row reads `verification_token`,
   `from_name` or a bare `code` (log `codeStatus`/`codeError` instead). The stack pins the same
   save settings off in `compose.yaml` via `check-instance-env.py`.

6. **Delivery state lives outside n8n.** A workflow must not use `getWorkflowStaticData` or carry
   `staticData`: the claim email's state is the Worker's `kofi_donations` row (migration 0026), so
   a replay or a second worker cannot disagree about whether the mail went.

7. **A Gmail workflow claims and settles through the Worker.** A workflow with a Gmail node must
   reference `KOFI_010_EMAIL_CLAIM_URL`, `KOFI_010_EMAIL_SENT_URL` and `KOFI_010_EMAIL_FAILED_URL`
   (and `.env.example` must define every `$env.NAME` the workflow reads), so a retry cannot
   duplicate or lose the mail.

   ./scripts/check-workflow-layout.py
Exit 0 when every workflow directory is complete, 1 otherwise.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
from workflow_files import load_expanded  # noqa: E402

LOGGER_ID = "eIs0rAK0fI090Wf1"  # kofi-090-workflow-log, the one shared workflow_log writer
ENV_USAGE = re.compile(r"\$env\b")
ENV_NAME = re.compile(r"\$env\.([A-Z0-9_]+)")
# A workflow Log node's query parameters must never read the Ko-fi verification token, the donor
# name, or the redeem code (codeStatus/codeError are fine: the \b keeps them out).
SECRET_IN_LOG = re.compile(r"verification_token|\bfrom_name\b|\bcode\b")
# The claim email's durable state lives on the Worker (issue #310), never in n8n static data.
EMAIL_STATE_ENV = (
    "KOFI_010_EMAIL_CLAIM_URL",
    "KOFI_010_EMAIL_SENT_URL",
    "KOFI_010_EMAIL_FAILED_URL",
)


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

    # The manifest holds @file: markers; read the rendered workflow so rules see the Code-node
    # bodies and SQL the way n8n receives them.
    expanded = load_expanded(wf_path)
    expanded_text = json.dumps(expanded)
    env_names = sorted(set(ENV_NAME.findall(expanded_text)))

    if ENV_USAGE.search(expanded_text) and not (path / ".env.example").exists():
        problems.append(
            "reads environment variables but has no .env.example — a fresh host cannot discover "
            "the required settings"
        )
    elif env_names and (path / ".env.example").exists():
        example_text = (path / ".env.example").read_text()
        for name in env_names:
            if not re.search(rf"^{re.escape(name)}=", example_text, re.M):
                problems.append(
                    f"reads $env.{name} but .env.example does not define it — a fresh host cannot "
                    f"discover the setting"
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

    # Workflow-owned logging through the one shared logger. Only the logger workflow owns a Postgres
    # node that inserts into workflow_log; every other workflow must call the logger at least once,
    # each call must survive a failing logger (onError continueRegularOutput, so a missing or
    # unpublished logger never changes the answer), and every Respond to Webhook node must be fed
    # only by such a call.
    nodes = wf.get("nodes", [])
    is_logger = wf.get("id") == LOGGER_ID
    pg_log_nodes = set()
    for node in nodes:
        if node.get("type") != "n8n-nodes-base.postgres":
            continue
        query = ((node.get("parameters") or {}).get("query")) or ""
        if isinstance(query, str) and query.startswith("@file:"):
            query_path = path / query[len("@file:") :]
            query = query_path.read_text() if query_path.exists() else ""
        if "workflow_log" in query:
            pg_log_nodes.add(node.get("name"))
    log_calls = set()
    for node in nodes:
        if node.get("type") != "n8n-nodes-base.executeWorkflow":
            continue
        target = ((node.get("parameters") or {}).get("workflowId") or {}).get("value")
        if target == LOGGER_ID:
            log_calls.add(node.get("name"))
            if node.get("onError") != "continueRegularOutput":
                problems.append(
                    f"logging call '{node.get('name')}' must set onError continueRegularOutput — a "
                    f"failed or unpublished logger must never change the answer or drop the item"
                )
    if is_logger:
        log_nodes = pg_log_nodes
        if not pg_log_nodes:
            problems.append("the logger workflow has no Postgres node that inserts into workflow_log")
        elif not (ROOT / "infra" / "postgres" / "01-workflow-log.sql").exists():
            problems.append("missing infra/postgres/01-workflow-log.sql for the workflow_log table")
    else:
        log_nodes = log_calls
        if pg_log_nodes:
            problems.append(
                f"owns a workflow_log insert ({', '.join(sorted(pg_log_nodes))}) — only "
                f"kofi-090-workflow-log writes the table; call it instead"
            )
        if not log_calls:
            problems.append(
                "no logging call — add an Execute Workflow node that calls kofi-090-workflow-log "
                "so failures are diagnosable without n8n execution storage"
            )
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
                f"every terminal branch must pass through a logging call"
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
    # The row a caller logs is built by the Code node(s) feeding its logging call, so those bodies
    # and the call's own parameters are what the scan reads; for the logger, its insert node.
    scanned = set(log_nodes)
    if not is_logger:
        for name in log_calls:
            scanned |= incoming.get(name, set())
    for node in expanded.get("nodes", []):
        if node.get("name") not in scanned:
            continue
        params = json.dumps(node.get("parameters") or {})
        match = SECRET_IN_LOG.search(params)
        if match:
            problems.append(
                f"Log node '{node.get('name')}' reads the secret field '{match.group(0)}' — "
                f"workflow_log must never carry the token, donor name or redeem code; log "
                f"codeStatus/codeError instead"
            )

    # Rule 6: delivery state lives outside n8n. Static data would survive executions and make the
    # workflow stateful (and invisible to the Worker's mutex); the claim email's state is the
    # Worker's kofi_donations row (issue #310).
    if "getWorkflowStaticData" in expanded_text or wf.get("staticData") not in (None, {}, []):
        problems.append(
            "workflow uses n8n static data — delivery state must live outside n8n (the Worker's "
            "kofi_donations row), so a replay or a second worker cannot disagree about it"
        )

    # Rule 7: a workflow that sends Gmail must claim and settle the send through the Worker's
    # durable state, or a Ko-fi replay can duplicate or lose the mail.
    if any(node.get("type") == "n8n-nodes-base.gmail" for node in nodes):
        for name in EMAIL_STATE_ENV:
            if name not in expanded_text:
                problems.append(
                    f"sends Gmail but never calls the Worker's email state endpoint ({name}) — "
                    f"claim before sending and settle after, or a retry can duplicate or lose the mail"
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
