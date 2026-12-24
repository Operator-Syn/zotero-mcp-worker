# The send log: one row per message tried

Issue #134. Every email the deployment sends goes through one function in `packages/core/src/mail.ts`, and
that function writes `email_log` before it asks the provider anything. This page owns the table and the
repository over it; the transport and the rules a sender follows are in
`packages/core/docs/08-mail.md`.

## The table

`migrations/0021_email_log.sql` adds `email_log`, one row per attempt: `tenant_id`, `template`,
`idempotency_key`, `recipient`, `status`, `provider_message_id`, `error`, `created_at` and `settled_at`
(epoch milliseconds, NULL until the row is settled), plus an `id` so the writer can settle the row it
claimed. `status` is `pending`, `sent` or `failed`, held by a CHECK. There is no foreign key to
`tenants`: the log records what was attempted and must outlive whatever happens to the tenant row.

## The unique index is the mutex, not a check

`(tenant_id, template, idempotency_key)` is unique, and that index is what makes a message go to a
tenant at most once per key. `EmailLogRepository.claim` does not look to see whether the key is free
and then insert; it runs one `INSERT ... ON CONFLICT (tenant_id, template, idempotency_key) DO NOTHING
RETURNING ...`, the same mechanism `recordNotices` uses for notices. A returned row means this attempt
owns the key and may send. An empty answer means an earlier attempt owns it, and the caller must not
send. Two retried webhook deliveries that race both pass a read-then-write check; the database admits
exactly one insert, and `packages/core/tests/email-log.test.ts` runs five concurrent claims to show it.

The key is unique per tenant **and** per template: two tenants may use the same key, and a tenant's
welcome does not spend the key of its receipt.

`settle` moves the claimed row to `sent` or `failed` in a statement guarded on `status = 'pending'`, so
a row settles at most once and a settled row is never rewritten.

## What a row may hold, and what it may not

A row is identifiers and an outcome. It holds the tenant, the template's name, the caller's key, the
recipient's address, the provider's message id and, for a failure, a short classified reason such as
`refused: HTTP 400 mj-0013` or `unavailable: timeout`. It holds **no subject, no body, no variable and
no secret**, and the table has no column that could: a copy of the mail would be a second place a
customer's content lives, outside the retention and disconnect paths. A test reads `PRAGMA table_info`
and fails if a column is added, so widening the table is a decision made in review, not by accident.
`error` carries the provider's identifiers (`ErrorCode`, `ErrorIdentifier`) and never its message text,
which can echo the address.

## A failed attempt keeps its row

A failure that happens **after** the claim leaves a `failed` row and the key stays spent, so a reader
can tell two things apart: no row means the message was never attempted, a `failed` row means it was
attempted and did not go. A row still `pending` long after `created_at` is an attempt whose Worker
died between the claim and the provider's answer. Whether the provider received the message is
unknown, and an unknown outcome is not a licence to send it again, so that key stays spent as well.

What leaves no row is a refusal **before** the claim: a missing credential, a malformed address, an
unknown template. Nothing was attempted, so nothing is recorded and the key is not spent; the same
call can be repeated once the cause is fixed.

**A consent refusal is the one pre-provider failure that does leave a row (issue #136).** A
non-transactional message's granted consent record is read after the claim, so a missing or withdrawn
record settles the claimed row `failed` with `consent: no consent record for this address and class` or
`consent: address left this class`, and the result carries `reason: 'consent'`; the provider is never
called and the key stays spent. The tables behind the record and the removal-link hashes are
`0027_email_consent.sql`, documented in `09-email-classes.md`; `email_log` itself is unchanged.
