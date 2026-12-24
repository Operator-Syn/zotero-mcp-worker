/**
 * Object retention, the number only. The privacy policy promises that copies
 * of files are deleted seven days after they were made, including after a
 * disconnect.
 *
 * `RETENTION_DAYS` is that promise stated once. Every other reference derives
 * from it: the read path and the disconnect path in `apps/mcp/src/retention.ts`,
 * the bucket lifecycle rule (which lives outside this repository and must be
 * set to the same number), and the sentence in each mail that names it
 * (`mail-templates/shared.ts`). A second literal `7` anywhere in the code is a
 * second promise waiting to disagree with the first.
 */

/** The policy's number. Changing it is a policy change, not a tuning knob. */
export const RETENTION_DAYS = 7;

export const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
