# Operating a suspension

Issue #149, the half #147 did not build.

`/connect/state` has answered a suspended tenant its own state since #147, and `0016_tenant_suspension_note.sql`
gave that answer two columns to read: `tenants.suspended_at` and `tenants.suspended_reason`. What was
still missing was any way to set them. Nothing in the deployment wrote `status = 'suspended'`: the only
route in was a hand-written `UPDATE` against production, with no record that it happened and no way back
except another hand-written `UPDATE`.

## The lever

```
bun scripts/tenant-status.mjs suspend --tenant <id> [--note "<sentence>"] [--operator <name>] [--remote]
bun scripts/tenant-status.mjs resume  --tenant <id> --status active|read_only [--operator <name>] [--remote]
bun scripts/tenant-status.mjs show    --tenant <id> [--remote]
```

- **One D1 batch per change.** The `UPDATE` and its audit row ride one `--command`, which wrangler sends
  as one batch, so they commit together or not at all. A status with no record, or a record with no
  status, is the failure the shape rules out — and it is not theoretical: with the audit vocabulary
  missing, the CHECK refuses the insert and the status change rolls back with it.
- **Local by default.** `--remote` is required for the deployed database and every run prints which one
  it touched. A mistyped command cannot stop a paying customer.
- **It reads the tenant back.** `d1 execute --json` does not report changed rows locally, so the script
  reads the tenant before the batch (a miss is a refusal with nothing written), and afterwards checks all
  three suspension columns and exactly one audit row stamped with this run's instant. An exit code
  proves nothing.
- **`resume` takes the status to return to**, `active` or `read_only`, and never derives it from the
  row: a tenant that was `read_only` before it was stopped must not come back writable.
- **`--note` is the sentence the customer reads.** It is free text because #147 chose a sentence rather
  than a code, bounded at 400 characters and refused if it carries a control character, since the value
  goes to a person. Omit it and the standing default applies.

## The audit, and the migration it needed

Each change writes `action = 'suspended'` or `'resumed'`, `field = 'status'`, `actor_kind = 'operator'`
and `actor_id` from `--operator`.

`0007` named both actions, which made this look free. It was not: `0008` and `0012` each **rebuilt**
`audit_events` to widen the vocabulary, and SQLite keeps only the newest CHECK. The surviving list
carried neither action nor the `status` field, so the row was refused. `0017_audit_suspension.sql` is
`0012`'s rebuild one widening on — every existing action kept, `suspended` and `resumed` added,
`credential` and `donation` kept, `status` added — and `AUDIT_ACTIONS`/`AUDIT_FIELDS` in
`packages/core/src/audit.ts` moved with it.

**Apply `0017` to the deployed database before the code that writes those rows is merged.** The script
says exactly that when the CHECK refuses it, because "constraint failed" reads as a broken command.

## The default sentence, which was wrong

With no note, `/connect/state` said _"This account's access is paused. Reply to your invitation email and
we will look at it."_ There is no mailer (M7 says the email system is **nothing**), so that sentence sent
a person to look for a message that was never sent — the same defect as the retired _"We will email you
when it is."_ waiting page (#30). It now names the operator's address, and `apps/mcp/tests/suspension.test.ts`
reads `apps/landing/src/content/legal.ts` and fails if the copy drifts from the address published there,
or if the sentence starts promising a message again.

## What is still not built

- **No email.** The sentence is the whole notification path, as it is for every other customer-facing
  event until M7 lands.
- **No timer.** A suspension lasts until an operator resumes it; there is no expiry column and no job.
- **No self-service.** A suspended person can sign in, read the sentence, and sign out. Nothing else.

## Where it is proven

- `scripts/tenant-status.mjs` against a local database: suspend with and without a note, `show`,
  `resume`, `resume --status read_only`, the audit rows read back, an unknown id refused with nothing
  written, and a rejected `--note`/`--operator`/tenant id never reaching wrangler.
- `packages/core/tests/audit.test.ts` — a suspension and its audit row are the same fact, and both new
  actions round-trip through the widened vocabulary.
- `apps/mcp/tests/connect.test.ts` — the route's answer for a suspended tenant, including the default
  sentence.
- `apps/mcp/tests/suspension.test.ts` — the sentence names a published address and promises no message.
