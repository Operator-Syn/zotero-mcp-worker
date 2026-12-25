---
version: 1
slug: "src-routes-index-tsx"
primary_target: "src/routes/index.tsx"
related_targets: []
---

# Surface brief: landing page

Scope: apps/landing, the public homepage (one route). Mode: Persuade.
Audience: researchers and thesis students using a cloud AI assistant. Job: understand the assistant can read their own Zotero library, trust it with the records, sign in with Google and connect a library.
Proof: the real twenty-tool catalogue and the destructive-action fences from the Worker; demo conversation authored and labelled synthetic. No prices, customers, dates, endpoints.
Constraints: TanStack Start SSR on a Worker, no secret, no D1. The one action is a link to the dashboard, which owns the Google sign-in.
Open decisions: none. The name is Eisora, and the terms and privacy pages are published.

## Direction contract

THESIS: The page is a thesis chapter handed back by an advisor. Every red margin note ("source?") is a question the assistant answers from the researcher's own Zotero library. It refuses the dark developer-tool hero with a terminal demo and a row of feature cards.

OWN-WORLD: Cream proof paper on a darker desk. Advisor's red pen in handwriting for questions, blue-black pen for the assistant's answers. A printed caslon-style serif sets the chapter. Components are proofreader's marks: a hand-circled word is the button, a caret inserts, a strike-through trashes, STET restores, a rubber stamp seals. No cards, no gradients, no mono costume.

STORY: A researcher sees the unsourced claims in their draft, understands that the assistant fills them from their own library, believes their records are safe (trash is the default, permanent delete needs an exact confirm, writes can be switched off), and signs in with Google. The page says plainly that the service is open.

FIRST VIEWPORT: At 1440 wide, a real thesis page on the left, about 760px, with a claim paragraph and two red margin notes. Activating a note makes a blue answer arrive as the footnote, tagged with the tool it used. On the right a 58px serif headline, one sentence, and the primary action as a hand-circled "Sign in with Google". Below 900px the headline and action come first and the page stacks beneath them.

FORM: Returned draft, position 1 of my ranked list of seven (the roll assigned the call slip at 5; the user picked this card). seed:8cbbbcf84291c31e

FINISH: "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"
