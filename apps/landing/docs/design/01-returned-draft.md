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

## Open

Product name (the page says `zotero-mcp`, a working name), the real endpoint, the terms and privacy pages, and the interest-list backend. The first three are in `PRODUCT.md`. The last is `INTEREST_LIST_ACTION` in `src/lib/interest.ts`.
