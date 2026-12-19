# apps/landing — scaffold

This workspace owns nothing yet. It exists so the public site's first code lands in the place it will keep, not at the repository root.

## What it will own

- The public homepage.
- Terms of service and privacy policy.
- Whatever static site or Worker serves them.

## Rules it inherits

- It binds no secret. A landing page that needs one means the split went wrong.
- It never touches D1 or a Zotero credential.
- It gets its own `wrangler.jsonc`, `worker-configuration.d.ts` and deploy script when its first real code arrives. There is deliberately no deploy config, no placeholder Worker and no fake entry point here today.
- It is not part of any root `check` chain until it has code to check.
