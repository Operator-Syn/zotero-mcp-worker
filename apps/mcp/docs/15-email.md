# Sending mail

Issue #134. `src/mail.ts` is the only code in this repository that sends email, and nothing calls it
yet: the first call site is the route that connects a key (issue #135). The table it writes is
documented in `packages/core/docs/07-email-log.md`.

## Consent comes first

**Nothing may be sent to a customer until the consent decision (issue #136) is recorded.** This page
owns that prerequisite. The route that sends the first message, #135, is the gate for it: it does not
call `sendMail` until the decision exists, and a reviewer of that route checks it. The mailer itself
cannot know whether consent was given, which is why the rule is stated here and not left to be
inferred from the code.

## The rules

- **One entry point.** `sendMail(db, env, { tenantId, to, template, vars, idempotencyKey })`. No route,
  webhook or script calls the provider, builds a mail body or reads the Mailjet secrets itself. A second
  way to send is a second place the rules below can be skipped.
- **One attempt, never a retry loop.** The provider is called once. A failure is logged and returned,
  and the key stays spent, so the same call afterwards answers `duplicate` and sends nothing. A second
  attempt is how a duplicate arrives, and a customer cannot un-receive an email. Sending again after a
  genuine failure is a deliberate act with a new key, decided by a person.
- **A mail failure is never the caller's error.** `sendMail` resolves to a result in every case and
  never throws or rejects: a missing secret, an unknown template, a bad address, a refusal, a 5xx, a
  timeout and a dead network are each `{status: 'failed', reason, error}` plus a `console.error`. A
  sign-in, a webhook or a tool call must not become a 500 because mail was down.
- **The recipient is never taken from a request body.** The caller reads the address from
  `accounts.email` or a table, for a tenant it has already resolved; a caller that cannot name a tenant
  cannot send. The mailer refuses anything that is not a syntactically valid address before any fetch.
- **Copy lives one file per message.** `src/mail-templates/<name>.ts` holds the subject, the text and
  the HTML, built from typed vars. No call site contains a sentence of a message. Vars are checked
  against the template's declared keys: an undeclared or missing one is a programming error and comes
  back as a failed result before anything is claimed, so a test run shows it. A number that is a policy
  (`RETENTION_DAYS`) is imported, and the endpoint is a var the caller reads from `env.MCP_RESOURCE`;
  neither is typed into the copy.
- **A log row is never a copy of the mail.** See the schema page.

## The two secrets and the sender

- `MAILJET_API_KEY` and `MAILJET_SECRET_KEY` are Worker secrets, set with `wrangler secret put`. They
  are optional in `src/env.d.ts` and **not** in `secrets.required`: a required secret would block every
  deploy until the values exist, and #135 adds them to the required list once they are set. Until
  then `sendMail` answers a failed result with reason `config`, calls nothing and spends no key.
- The Basic header is `base64(key:secret)`, built in code and sent only as the `Authorization` header.
  It never appears in a URL, a log line, a result or a log row.
- `MAIL_FROM` is `notices@eisora.syn-forge.com`, named "Eisora". It must match an Active sender on the
  Mailjet account, whose sender domain `eisora.syn-forge.com` is validated (SPF and DKIM; DMARC is
  published at `p=none`). The sender is a validation fact held by the provider, not a request
  parameter, so it is a constant and no caller chooses it. Never send as another address, and never
  as a person's own mailbox.

## A 200 does not mean sent

Mailjet answers `200` with `{"Messages":[{"Status": "success" | "error", "To": [{"MessageID", ...}],
"Errors": [...]}]}`. The result is **`Messages[0].Status === 'success'`**, and the provider's id is
`Messages[0].To[0].MessageID`. Anything else, including a `200` whose status is `error`, is a failure
carrying the provider's error identifiers. `response.ok` is never the result, and
`tests/mail.test.ts` has a test whose only job is the `200` with `Status: "error"`.

`MessageID` is a 64-bit integer, and JSON parsing rounds anything past 2^53, so the id is read from
the response text; `MessageUUID` is the fallback. Both `TextPart` and `HTMLPart` are sent, because
Mailjet does not make a text part from HTML.

Failures are classified once, in the row's `error` and the result's `reason`: `refused` means the
provider answered and rejected the message or the address (a 4xx, or a `200` with `Status: "error"`, with
`recipient refused` when the error names the `To` field), and `unavailable` means the provider could not
be reached or did not finish (a 5xx or 429, a network failure, a timeout, an answer that cannot be
read). No code Mailjet does not send is invented. The deadline is `REQUEST_TIMEOUT_MS`, an
`AbortSignal.timeout`, as in `src/paypal.ts`.

## Message classes

Each template declares a class. `service` is the only one: a message the recipient's own action
caused (connecting a key), which is why it carries no unsubscribe link. A message the customer did not cause
(an announcement, a reminder) is not `service`, needs its own class with its own rules, and does not
get added by giving a template the `service` label.
