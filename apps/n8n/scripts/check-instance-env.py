#!/usr/bin/env python3
"""Fail when the instance would be silently weakened, or when a workflow depends on a limit
nobody recorded.

n8n 3.0 moved several limits that are invisible until an execution hits them:
  - Code-node task timeout default 300s -> 60s
  - Compression decompressed size 2 GiB -> 256 MiB, zip entries 5000 -> 1000
  - unverified community packages on by default -> off
  - manual executions on the main instance -> always on workers
(n8n runs in regular mode here: its queue worker hook persists webhook execution data even with
save-on-success none; regular mode honours the policy and hard-deletes when pruning is off)

Pinning those values in compose fixes today. This check keeps them fixed. It also pins n8n's own
execution storage off entirely: raw webhook deliveries can carry secrets (the Ko-fi body has a
verification token and donor address) and the workflow log is the only diagnostic record.
It resolves the
compose `environment:` block the way compose would (`${VAR:-default}` from .env, falling back
to .env.example when no .env exists), so it runs on a machine with no Docker daemon.

It pins the two bounds on unauthenticated `workflow_log` growth as well: the public
`POST /webhook/kofi` carries a global rate and connection budget in `infra/nginx/eisora-n8n.conf`
(the per-source zone alone does not bound many source addresses), and the scheduled
`kofi-100-workflow-log-prune` workflow deletes rows older than `KOFI_100_RETENTION_DAYS` every day
using `prune_log_rows()` from `infra/postgres/01-workflow-log.sql`. Without either, an
unauthenticated delivery still writes intake rows before the Worker answers and the table grows
without bound.

    ./scripts/check-instance-env.py
Exit 0 when the instance is safe to run, 1 otherwise.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COMPOSE = ROOT / "compose.yaml"
NGINX_CONF = ROOT / "infra" / "nginx" / "eisora-n8n.conf"
SCHEMA_SQL = ROOT / "infra" / "postgres" / "01-workflow-log.sql"
PRUNE_WORKFLOW = ROOT / "workflows" / "kofi-100-workflow-log-prune" / "workflow.json"
REF = re.compile(r"^\$\{([A-Z0-9_]+)(?:(:-|:\?)([^}]*))?\}$")

sys.path.insert(0, str(Path(__file__).resolve().parent))
from workflow_files import load_expanded  # noqa: E402


def env_file(path: Path) -> dict:
    values = {}
    if not path.exists():
        return values
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        values[key.strip()] = value.strip().strip('"').strip("'")
    return values


def resolved_env():
    """What the n8n container receives: compose defaults resolved against .env."""
    env = env_file(ROOT / ".env") or env_file(ROOT / ".env.example")
    lines = COMPOSE.read_text().splitlines()
    try:
        start = next(i for i, l in enumerate(lines) if l.strip() == "environment: &n8n_environment")
    except StopIteration:
        print("check-instance-env: compose.yaml has no environment: &n8n_environment block", file=sys.stderr)
        return None
    merged = {}
    for line in lines[start + 1:]:
        if line.strip() and not line.startswith("      "):
            break
        m = re.match(r"^      ([A-Z0-9_]+): (.+)$", line)
        if not m:
            continue
        key, raw = m.group(1), m.group(2).strip()
        ref = REF.match(raw.strip('"'))
        if ref:
            name, op, rest = ref.group(1), ref.group(2), ref.group(3)
            value = env.get(name)
            if value is None or value == "":
                if op == ":-":
                    value = rest
                else:
                    print(f"check-instance-env: {key} needs {name}, which is not set in .env or .env.example", file=sys.stderr)
                    return None
            merged[key] = value
        else:
            merged[key] = raw.strip('"')
    return merged


def check_kofi_global_limit():
    """The one public webhook must carry a global budget, not only a per-source one."""
    problems = []
    if not NGINX_CONF.exists():
        return ["infra/nginx/eisora-n8n.conf is missing — the public webhook has no rate limit"]
    conf = NGINX_CONF.read_text()
    # A zone keyed on $binary_remote_addr is per source; any other key here is constant for the
    # whole server block and therefore a global budget shared by every source address.
    req_zones = {
        name: key
        for key, name in re.findall(r"limit_req_zone\s+(\S+)\s+zone=([A-Za-z0-9_]+):", conf)
    }
    conn_zones = {
        name: key
        for key, name in re.findall(r"limit_conn_zone\s+(\S+)\s+zone=([A-Za-z0-9_]+):", conf)
    }
    global_req = {name for name, key in req_zones.items() if key != "$binary_remote_addr"}
    global_conn = {name for name, key in conn_zones.items() if key != "$binary_remote_addr"}
    if not global_req:
        problems.append(
            "infra/nginx/eisora-n8n.conf has no global limit_req_zone (constant or $server_name key) "
            "— the per-source zone bounds one address, not unauthenticated workflow_log growth"
        )
    if not global_conn:
        problems.append(
            "infra/nginx/eisora-n8n.conf has no global limit_conn_zone (constant or $server_name key) "
            "— nothing caps concurrent unauthenticated webhook requests"
        )
    match = re.search(r"location\s*=\s*/webhook/kofi\s*\{", conf)
    if not match:
        problems.append("infra/nginx/eisora-n8n.conf has no `location = /webhook/kofi` block")
        return problems
    # Walk the braces: the location block contains `limit_except POST { deny all; }`, so a
    # non-greedy regex would stop at that inner brace and miss the real directives.
    depth = 1
    index = match.end()
    while index < len(conf) and depth:
        if conf[index] == "{":
            depth += 1
        elif conf[index] == "}":
            depth -= 1
        index += 1
    body = conf[match.end() : index - 1]
    used_req = set(re.findall(r"limit_req\s+zone=([A-Za-z0-9_]+)", body))
    if global_req and not (used_req & global_req):
        problems.append(
            "location = /webhook/kofi applies no global limit_req zone — the global budget is "
            "defined but never enforced there"
        )
    used_conn = set(re.findall(r"limit_conn\s+([A-Za-z0-9_]+)", body))
    if global_conn and not (used_conn & global_conn):
        problems.append(
            "location = /webhook/kofi applies no global limit_conn zone — the connection cap is "
            "defined but never enforced there"
        )
    return problems


def check_retention_schedule():
    """workflow_log must be pruned on a schedule, or the intake rows accumulate forever."""
    problems = []
    if not SCHEMA_SQL.exists():
        problems.append("infra/postgres/01-workflow-log.sql is missing — workflow_log has no prune function")
    elif "FUNCTION prune_log_rows" not in SCHEMA_SQL.read_text():
        problems.append(
            "infra/postgres/01-workflow-log.sql does not define prune_log_rows() — the scheduled "
            "prune has nothing to call"
        )
    if not PRUNE_WORKFLOW.exists():
        problems.append(
            "workflows/kofi-100-workflow-log-prune/workflow.json is missing — no scheduled prune "
            "deletes old workflow_log rows"
        )
        return problems
    try:
        wf = load_expanded(PRUNE_WORKFLOW)
    except (json.JSONDecodeError, SystemExit) as exc:
        problems.append(f"workflows/kofi-100-workflow-log-prune/workflow.json cannot be read: {exc}")
        return problems
    nodes = wf.get("nodes", [])
    if not any(node.get("type") == "n8n-nodes-base.scheduleTrigger" for node in nodes):
        problems.append("workflows/kofi-100-workflow-log-prune has no schedule trigger — the prune never runs")
    if not any(
        node.get("type") == "n8n-nodes-base.postgres"
        and "prune_log_rows" in str((node.get("parameters") or {}).get("query") or "")
        for node in nodes
    ):
        problems.append(
            "workflows/kofi-100-workflow-log-prune has no Postgres node calling prune_log_rows() — "
            "the scheduled workflow deletes nothing"
        )
    prepare = next((node for node in nodes if node.get("name") == "Prepare Prune"), None)
    if prepare is None:
        problems.append(
            "workflows/kofi-100-workflow-log-prune has no Prepare Prune validation node — a missing "
            "or below-floor retention window would reach SQL unopened"
        )
    elif prepare.get("onError") != "continueRegularOutput":
        problems.append(
            "workflows/kofi-100-workflow-log-prune Prepare Prune must set onError "
            "continueRegularOutput — a failed validation must still reach Log Prune Failed and "
            "write a workflow_log row"
        )
    if not any(
        node.get("type") == "n8n-nodes-base.executeWorkflow"
        and ((node.get("parameters") or {}).get("workflowId") or {}).get("value") == "eIs0rAK0fI090Wf1"
        and node.get("onError") == "continueRegularOutput"
        for node in nodes
    ):
        problems.append(
            "workflows/kofi-100-workflow-log-prune has no onError-safe call to kofi-090-workflow-log "
            "— prune outcomes would be invisible with execution storage off"
        )
    if "KOFI_100_RETENTION_DAYS" not in json.dumps(wf):
        problems.append(
            "workflows/kofi-100-workflow-log-prune never reads KOFI_100_RETENTION_DAYS — the "
            "documented retention window is not applied"
        )
    return problems


REQUIRED = {
    "N8N_RUNNERS_TASK_TIMEOUT": (
        "int", 300,
        "Code-node timeout. 3.0 lowers the default from 300s to 60s; pinned above the old default so a "
        "future workflow is not aborted mid-task on an upgrade.",
    ),
    "N8N_COMPRESSION_NODE_MAX_DECOMPRESSED_SIZE_BYTES": (
        "int", 1,
        "Compression ceiling must be stated, not inherited: 3.0 lowers it from 2 GiB to 256 MiB.",
    ),
    "N8N_COMPRESSION_NODE_MAX_ZIP_ENTRIES": (
        "int", 1,
        "Compression entry ceiling must be stated, not inherited: 3.0 lowers it from 5000 to 1000.",
    ),
    "N8N_UNVERIFIED_PACKAGES_ENABLED": (
        "bool", None,
        "3.0 disables unverified community packages by default; the value must be deliberate.",
    ),
    "EXECUTIONS_MODE": (
        "exact", "regular",
        "queue-mode workers save webhook execution data even when the save policy is none; regular "
        "mode honours the policy and removes the run.",
    ),
    "EXECUTIONS_DATA_PRUNE": (
        "exact", "false",
        "with pruning off, deleting a non-saved execution is an immediate hard delete rather than a "
        "soft-delete marker that stays readable until a prune pass.",
    ),
    "EXECUTIONS_DATA_SAVE_ON_SUCCESS": (
        "exact", "none",
        "successful execution storage would retain the raw webhook body (verification token, donor "
        "address) and the redeem code; workflow_log owns diagnostics.",
    ),
    "EXECUTIONS_DATA_SAVE_ON_ERROR": (
        "exact", "none",
        "failed execution storage would retain the raw webhook body (verification token, donor "
        "address) and the redeem code for the retention window.",
    ),
    "EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS": (
        "exact", "false",
        "manual UI runs would still save payloads and codes; execution storage stays off.",
    ),
    "KOFI_100_RETENTION_DAYS": (
        "int", 7,
        "the scheduled workflow_log prune deletes rows older than this window; unauthenticated "
        "intake rows accumulate without it, and a window under 7 days drops the diagnostic record "
        "before an incident is investigated.",
    ),
}


def main():
    env = resolved_env()
    if env is None:
        return 1
    problems = []
    for key, (kind, minimum, why) in REQUIRED.items():
        value = env.get(key)
        if value is None or value == "":
            problems.append(f"{key} is not set in the rendered config — {why}")
            continue
        if kind == "int":
            try:
                number = int(value)
            except ValueError:
                problems.append(f"{key}={value!r} is not an integer — {why}")
                continue
            if number < minimum:
                problems.append(f"{key}={number} is below {minimum} — {why}")
        elif kind == "bool":
            if value.lower() not in ("true", "false", "1", "0"):
                problems.append(f"{key}={value!r} is not a boolean — {why}")
        elif kind == "exact":
            if value.lower() != str(minimum).lower():
                problems.append(f"{key}={value!r} must be {minimum!r} — {why}")
    problems.extend(check_kofi_global_limit())
    problems.extend(check_retention_schedule())
    if problems:
        for p in problems:
            print(f"FAIL {p}")
        return 1
    print(f"ok   {len(REQUIRED)} pinned instance settings are set and workable")
    print("ok   /webhook/kofi has a global rate and connection budget in nginx")
    print("ok   workflow_log retention is scheduled and prune_log_rows() exists")
    return 0


if __name__ == "__main__":
    sys.exit(main())
