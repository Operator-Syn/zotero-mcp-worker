# The returned draft

The homepage is a thesis chapter handed back by an advisor. Red margin notes ask "source?", and the page answers each from the researcher's own Zotero library. The audience is researchers and thesis students, and the one call to action is an interest-list signup.

## Why this direction

A neo-brutalist study desk and a dark developer-tool page were both on the table. The developer-tool page was rejected because it speaks to someone who already reads MCP docs, and this audience does not. The study desk was a faithful translation of the first lean but nothing in a researcher's day looks like it. The returned draft is a thing this audience has been handed and dreaded, which is the feeling the product removes.

## The world

- **Surface:** a desk of stacked paper sheets, tape, a paper clip, a sticky note, a shelf of library spines, a tractor-feed printout.
- **Type:** Libre Caslon Text for print (400, 700, 400 italic), Reenie Beanie for the reviewer's pen. Self-hosted in `public/fonts/`, so the page makes no third-party font request.
- **Marks:** red pen asks, blue pen answers. Proofreader's marks carry meaning: strike (recoverable trash), stet (restore), dele (permanent delete, fenced). Drawn SVG, never glyphs or emoji.

## Interactions, and what each proves

| Where         | What it does                                                | The claim it backs                                                                      |
| ------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Hero          | Press a red note and it resolves to a citation              | The assistant finds the source in your library                                          |
| Which library | Type a selector, get the real resolution outcome or refusal | A wrong library name is refused, never guessed                                          |
| Safe to write | Strike, restore, wrong key, right key, writes off           | Trash is the default, permanent delete needs the exact key, one switch stops all writes |
| Works cited   | Filter twenty tools by read or write                        | The surface is small and the writes are labelled                                        |

## Motion

One authored moment: the hero's marks draw in and notes resolve. Everything else is a short reveal on entry. All of it is off under `prefers-reduced-motion`.

**Motion replays.** A reveal, a pen stroke and the hero's moment play every time the reader scrolls back to them, not once per page load. The reader should never need a refresh to see them again.

- An element counts as entered when it crosses the threshold inside the viewport shrunk by its bottom margin, so a reveal starts when it can be seen.
- It resets only once it is fully outside the viewport (a second observer, whole viewport, threshold 0). Nothing un-draws in front of the reader, and hovering at the edge cannot make it flicker. One observer cannot do both: resetting on the shrunk viewport would un-draw an element that is still partly visible.
- The hero goes back to unsourced when it has fully left the screen, and its first note answers itself again on return. A note the reader resolved by hand resets too.
- The demos keep their state. Typed text, struck items and the writes switch are the reader's own input, so scrolling away never wipes it; their own small animations replay because they are keyed to state changes.
- Where it lives: `src/lib/watchInView.ts` (the rule, tested in `tests/watchInView.test.ts`), wrapped by `src/hooks/useInView.ts`. There is no "once" option on purpose: a page that plays a motion once feels broken on the second visit.

**Folder tabs end on one baseline.** An inactive tab is shorter and the active one stands taller; all of them end on the rule below. Never push a tab down with `translate` to look inactive: a translate does not move the layout box, so the tab hangs below the rule and floats over the page (seen on the section nav, 2026-12-20). The parent aligns bottoms with `items-end`.

## Open

The real endpoint (the product name, Eisora, is settled), the terms and privacy pages, and the interest-list backend. The first three are in `PRODUCT.md`. The last is `INTEREST_LIST_ACTION` in `src/content/site.ts`.
