/**
 * The page learns who is signed in with a script, so with script off the "checking" line would read forever. The root
 * document lifts it here and the page shows a `<noscript>` explanation, with a plain sign-in link, in its place.
 * `tests/jsdom/page.test.tsx` holds that the marker and this rule still name the same attribute.
 */
export const NO_SCRIPT_CSS = '[data-needs-script]{display:none}';
