/**
 * Where the call to action goes: the dashboard, which carries the Google sign-in and brings the person back after.
 * It must be the dashboard origin the Workers trust (`DASHBOARD_ORIGIN` in `packages/core/src/dashboard.ts`), and
 * `tests/signin.test.tsx` holds it there. It is a public value; this workspace binds no secret.
 */
export const SIGN_IN_URL = 'https://dash.eisora.syn-forge.com/';

/**
 * The product name and the one hostname it is served from. The name is a coinage chosen to be unique; it is not a
 * Zotero product and implies no affiliation. `tests/deploy.test.ts` holds `PRODUCT_HOST` to the Worker's route.
 */
export const PRODUCT_NAME = 'Eisora';
export const PRODUCT_HOST = 'eisora.syn-forge.com';

/** The homepage's title and description: the tab, the search result and the share card all say these words. */
export const SITE_TITLE = `${PRODUCT_NAME}: give your advisor the source before they ask`;
export const SITE_DESCRIPTION =
  'Connect your Zotero library to your AI assistant. It finds the paper, reads the record and builds the citation. Not open to everyone yet, but you can already sign in with Google and connect a library.';

export const SECTIONS = [
  { id: 'draft', label: 'The draft' },
  { id: 'how', label: 'How it reads' },
  { id: 'library', label: 'Which library' },
  { id: 'safety', label: 'Safe to write' },
  { id: 'tools', label: 'Works cited' },
  { id: 'submit', label: 'Submit' },
] as const;

export type SectionId = (typeof SECTIONS)[number]['id'];
