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

    ./scripts/check-instance-env.py
Exit 0 when the instance is safe to run, 1 otherwise.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COMPOSE = ROOT / "compose.yaml"
REF = re.compile(r"^\$\{([A-Z0-9_]+)(?:(:-|:\?)([^}]*))?\}$")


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
    if problems:
        for p in problems:
            print(f"FAIL {p}")
        return 1
    print(f"ok   {len(REQUIRED)} pinned n8n settings are set and workable")
    return 0


if __name__ == "__main__":
    sys.exit(main())
