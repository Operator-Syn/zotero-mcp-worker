/**
 * The deploy gate for the privacy policy and the terms. `bun run check:legal` exits non-zero while a fact the pages
 * state is one the repository cannot supply: the operator's name, a contact address, or a file or backup expiry that a
 * bucket lifecycle rule has to enforce. The `deploy` job in `.github/workflows/landing.yml` runs it before it
 * publishes, so the pages can be merged and tested while the deploy stays closed. It is deliberately not part of
 * `check`, which gates every change to the workspace and must stay green for work that has nothing to do with these
 * pages.
 */
import { unsetFields } from '../src/content/legal';

const unset = unsetFields();

// Throwing is the exit: an uncaught error ends the process non-zero, and this file then needs no Node types.
if (unset.length > 0) {
  throw new Error(
    `The privacy policy and the terms are not ready to publish. Still open in src/content/legal.ts: ${unset.join(', ')}`,
  );
}

console.log(
  'The privacy policy and the terms name an operator and a contact, and the file and backup expiries are enforced.',
);
