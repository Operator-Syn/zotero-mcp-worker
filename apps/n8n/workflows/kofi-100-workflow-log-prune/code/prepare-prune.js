// Read the retention window once and validate it before any SQL runs. compose.yaml pins a default
// of 90 days through KOFI_100_RETENTION_DAYS; a non-integer or empty value stops the run rather
// than guessing a window (the SQL function also guards against a value below 1).
const raw = $env.KOFI_100_RETENTION_DAYS;
const retentionDays = Number.parseInt(raw ?? '', 10);
if (!Number.isInteger(retentionDays) || retentionDays < 1) {
  throw new Error(`KOFI_100_RETENTION_DAYS must be a positive integer, got ${raw}`);
}
return [{ json: { retentionDays } }];
