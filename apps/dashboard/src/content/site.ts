/** The product name, as `apps/landing` spells it. A coinage; not a Zotero product and it implies no affiliation. */
export const PRODUCT_NAME = 'Eisora';

/** The landing page the wordmark links to. `apps/landing/wrangler.jsonc` routes this host; the landing test holds it. */
export const LANDING_URL = 'https://eisora.syn-forge.com/';

/** Where a person creates a Zotero API key. Zotero's own page, not ours. */
export const ZOTERO_KEYS_URL = 'https://www.zotero.org/settings/keys';

/**
 * How long a copy of a PDF or a rendered page image stays in the server's storage, in days. Must match `FILE_COPY_DAYS`
 * in `apps/landing/src/content/legal.ts`, which the privacy policy states; the Connect page repeats the number when it
 * tells a person what is stored. Written once here, so the page cannot drift from the policy it links to.
 */
export const FILE_COPY_DAYS = 7;

/**
 * The operator's published contact address, the first of `CONTACT_EMAILS` in `apps/landing/src/content/legal.ts`. The
 * receipt prints it; `tests/jsdom/receipt.test.tsx` reads the landing source and fails if the two differ.
 */
export const CONTACT_EMAIL = 'operator.synaciel@gmail.com';
