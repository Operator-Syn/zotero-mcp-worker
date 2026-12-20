/**
 * The deploy gate for the privacy policy and the terms. `bun run check:legal` exits non-zero while a fact the pages
 * state is one the repository cannot supply: the operator's name, a contact address, a seven-day file expiry that
 * nothing yet enforces, or a Worker still running without tenancy, which ignores the key a person pastes. The `deploy` job in `.github/workflows/landing.yml` runs it before it publishes, so the pages
 * can be merged and tested while the deploy stays closed. It is deliberately not part of `check`, which gates every
 * change to the workspace and must stay green for work that has nothing to do with these pages.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CONTACT_EMAILS, FILE_EXPIRY_ENFORCED, OPERATOR_NAME, openFacts, tenancyIsOn } from '../src/content/legal';

/** The pages say the service uses the key a person pastes. It does so only where the MCP Worker runs with tenancy on. */
const wrangler = readFileSync(fileURLToPath(new URL('../../mcp/wrangler.jsonc', import.meta.url)), 'utf8');
const tenancyOn = tenancyIsOn(wrangler);

const unset = openFacts({
  operator: OPERATOR_NAME,
  contacts: CONTACT_EMAILS,
  expiryEnforced: FILE_EXPIRY_ENFORCED,
  tenancyOn,
});

// Throwing is the exit: an uncaught error ends the process non-zero, and this file then needs no Node types.
if (unset.length > 0) {
  throw new Error(
    `The privacy policy and the terms are not ready to publish. Still open in src/content/legal.ts: ${unset.join(', ')}`,
  );
}

console.log('The privacy policy and the terms name an operator and a contact, and the file expiry is enforced.');
