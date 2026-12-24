# apps/n8n tests

This app has no test runner of its own. `scripts/workflows.sh check` — run by the root
`bun run check` as `check:n8n` — is its check suite: the pinned n8n settings resolve and are
workable, every `$('Node')` reference and connection resolves, each workflow directory has its
README, env template and named credentials, and Biome is clean on the Code-node bodies. The
contract the workflow depends on is held on the other side by the Worker's tests:
`apps/mcp/tests/kofi-webhook.test.ts` pins the `{ received, outcome, created }` answer the
workflow reads, `apps/mcp/tests/kofi-code.test.ts` pins the `/kofi/code` endpoint and code shape the
`Fetch Donation Code` node fetches, `apps/mcp/tests/donate-claim.test.ts` pins the claim route the
email points at, and `apps/mcp/tests/donate-redeem.test.ts` pins the single-use redeem/claim mutex.

A live delivery is verified by hand: Ko-fi's "Send Test" button and one real tip, per
`docs/operations/01-deployment.md` §5.
