// Read the retention window once and validate it before any SQL runs. The documented floor is 7
// days: compose.yaml pins 90 through KOFI_100_RETENTION_DAYS and check-instance-env.py rejects a
// smaller value at the gate. A missing, non-integer or below-floor value returns a failure item
// instead of throwing, so the scheduled run routes to Row Prune Failed and still writes a
// workflow_log row through kofi-090-workflow-log.
const raw = $env.KOFI_100_RETENTION_DAYS;
const retentionDays = Number.parseInt(raw ?? '', 10);
if (!Number.isInteger(retentionDays) || retentionDays < 7) {
  return [
    {
      json: {
        retentionDays: null,
        error: `KOFI_100_RETENTION_DAYS must be an integer of at least 7 days, got ${raw}`,
      },
    },
  ];
}
return [{ json: { retentionDays } }];
