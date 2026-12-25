#!/usr/bin/env bash
# Run one workflow_log retention prune on the host, by hand or from a timer. The armed
# kofi-100-workflow-log-prune workflow runs the same delete daily. The SQL, window default and
# greatest(..., 1) guard live in one place: infra/postgres/01-workflow-log.sql's prune_log_rows().
#
#   ./scripts/prune-workflow-log.sh               # rows older than KOFI_100_RETENTION_DAYS (default 90)
#   ./scripts/prune-workflow-log.sh 30            # rows older than 30 days
#   ./scripts/prune-workflow-log.sh --dry-run 30  # count what would be deleted, delete nothing
set -euo pipefail

cd "$(dirname "$0")/.."

dry_run=0
if [ "${1:-}" = "--dry-run" ]; then
  dry_run=1
  shift
fi
days="${1:-${KOFI_100_RETENTION_DAYS:-90}}"
if ! [[ "$days" =~ ^[0-9]+$ ]] || [ "$days" -lt 7 ]; then
  echo "retention must be an integer number of days, at least 7 (got '$days')" >&2
  exit 1
fi

[ -f .env ] || { echo "no .env in $(pwd) — run this on the host that runs the stack" >&2; exit 1; }

psql_db() {
  docker compose exec -T postgres psql \
    -U "$(grep '^POSTGRES_USER=' .env | cut -d= -f2)" \
    -d "$(grep '^POSTGRES_DB=' .env | cut -d= -f2)" -tAc "$1"
}

if [ "$dry_run" = 1 ]; then
  count=$(psql_db "SELECT count(*) FROM workflow_log WHERE logged_at < now() - make_interval(days => $days);")
  echo "dry run: $count workflow_log row(s) older than $days day(s) would be pruned"
else
  deleted=$(psql_db "SELECT prune_log_rows($days);")
  echo "pruned $deleted workflow_log row(s) older than $days day(s)"
fi
