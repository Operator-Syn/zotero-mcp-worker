# kofi-060-worker-record

The shared "record the payment" step. It posts the delivery's form body to the Worker so the
payment is recorded, and hands back what the Worker answered. Every type workflow calls it; none
of them forwards anything itself.

It is not a second source of truth. The Worker (`apps/mcp/src/kofi.ts`) verifies Ko-fi's
`verification_token`, classifies the payment and is the mutex on `kofi_transaction_id`. This
workflow only carries the bytes there and reports the answer.

## Flow

`When Executed by Another Workflow` → `Forward to Worker` → `Worker Accepted?` →
(true) `Result Recorded` / (false) `Row Worker Failure` → `Log Worker Failure` → `Result Worker Failed`

- Input: the delivery item built by `kofi-001-webhook-intake` (and extended by the type workflow
  with `emailHint`). `Forward to Worker` posts `delivery.formBody` and nothing else, so the body the
  Worker receives is byte-identical to what the intake built: Ko-fi's `data` field as sent, the one
  exception being the test sample's rewritten `kofi_transaction_id` (done once, in the intake).
- `Worker Accepted?` requires HTTP `200` **and** the Worker's JSON contract: an object body with
  `received === true` and `typeof outcome === 'string'` (issue #393). A `200` from a proxy or a
  maintenance page without that body is refused `worker_failed`, as a non-200 is, so a `200` alone
  never looks like a recorded payment.
- A non-200, a contract-less 200 or an unreachable Worker never throws: `status` is the HTTP status,
  or `0` with `forwardError`.
- Output on an accepted 200: `{ recorded: true, status, body, delivery }`, which is exactly the input
  `kofi-010-donation-email` reads. Output otherwise: `{ respond: 'worker_failed' }` after one
  `forward` row (`worker_unreachable` or `worker_http_<status>`, level `error`) under this
  workflow's name. A crash returns nothing, and the caller treats that as a failure too.

## Environment

`KOFI_010_WORKER_URL` (the Worker's `/kofi/webhook`) is the only variable, in the gitignored `.env`
beside this README (`cp .env.example .env`, listed in `compose.yaml`). The name keeps its `010`
prefix: it is the variable the stack already carries, and renaming it would need a host edit for no
benefit. No secret in it: the token travels inside the forwarded body.

## Logging

Calls `kofi-090-workflow-log`; see its README. Only the failure branch writes a row here: a
recorded payment is logged by the type workflow that called this one.

## Running it

Import and publish `kofi-090-workflow-log` first, then this one, then `kofi-010-donation-email` and
the type workflows, with the intake last (`docs/operations/01-deployment.md`).
