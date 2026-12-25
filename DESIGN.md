---

name: Eisora
description: A thesis draft handed back with notes in the margin, and every note answered from the researcher's own library.

colors:

    desk: "#d8d1bd"
    desk-deep: "#c6bda3"
    paper: "#f8f5ec"
    paper-old: "#efe9d8"
    ink: "#1d1b18"
    ink-soft: "#4a463f"
    red-pen: "#bf352b"
    blue-pen: "#25408a"
    marker: "#ffe566"
    manila: "#e3c887"
    manila-deep: "#cfae63"

typography:

    display:
        fontFamily: '"Libre Caslon Text", "Iowan Old Style", "Palatino Linotype", Georgia, serif'
        fontSize: "clamp(2.5rem, 5.3vw, 4.7rem)"
        fontWeight: 700
        lineHeight: 0.98
        letterSpacing: "-0.025em"
    headline:
        fontFamily: '"Libre Caslon Text", "Iowan Old Style", "Palatino Linotype", Georgia, serif'
        fontSize: "clamp(2.2rem, 4.8vw, 4.2rem)"
        fontWeight: 700
        lineHeight: 1.02
        letterSpacing: "-0.025em"
    headline-operate:
        fontFamily: '"Libre Caslon Text", "Iowan Old Style", "Palatino Linotype", Georgia, serif'
        fontSize: "clamp(1.9rem, 4.4vw, 2.9rem)"
        fontWeight: 700
        lineHeight: 1.05
        letterSpacing: "-0.025em"
    title:
        fontFamily: '"Libre Caslon Text", "Iowan Old Style", "Palatino Linotype", Georgia, serif'
        fontSize: "1.3rem"
        fontWeight: 700
    body:
        fontFamily: '"Libre Caslon Text", "Iowan Old Style", "Palatino Linotype", Georgia, serif'
        fontSize: "1.0625rem"
        fontWeight: 400
        lineHeight: 1.7
    pen-action:
        fontFamily: '"Reenie Beanie", "Segoe Print", "Bradley Hand", cursive'
        fontSize: "2rem"
        fontWeight: 400
        lineHeight: 1
    pen-action-small:
        fontFamily: '"Reenie Beanie", "Segoe Print", "Bradley Hand", cursive'
        fontSize: "1.5rem"
        fontWeight: 400
        lineHeight: 1
    pen-label:
        fontFamily: '"Reenie Beanie", "Segoe Print", "Bradley Hand", cursive'
        fontSize: "1.6rem"
        fontWeight: 400
        lineHeight: 1
    code:
        fontFamily: 'ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, monospace'
        fontSize: "0.95rem"
        fontWeight: 400

rounded:

    focus: "4px"
    drawer: "4px"
    stamp: "6px"
    folder-tab: "0.7rem"
    pill: "999px"

components:

    pen-button:
        backgroundColor: "transparent"
        textColor: "{colors.red-pen}"
        typography: "{typography.pen-action}"
        padding: "0.35rem 1.5rem 0.5rem"
    pen-button-hover:
        backgroundColor: "{colors.red-pen}"
        textColor: "{colors.paper}"
    pen-button-blue:
        backgroundColor: "transparent"
        textColor: "{colors.blue-pen}"
        typography: "{typography.pen-action}"
    pen-button-blue-hover:
        backgroundColor: "{colors.blue-pen}"
        textColor: "{colors.paper}"
    pen-button-small:
        textColor: "{colors.red-pen}"
        typography: "{typography.pen-action-small}"
        padding: "0.2rem 1rem 0.35rem"
    sheet:
        backgroundColor: "{colors.paper}"
        textColor: "{colors.ink}"
    sheet-old:
        backgroundColor: "{colors.paper-old}"
        textColor: "{colors.ink}"
    field:
        backgroundColor: "transparent"
        textColor: "{colors.ink}"
        typography: "{typography.code}"
        padding: "0.5rem 0.25rem"
    stamp:
        rounded: "{rounded.stamp}"
        padding: "0.15em 0.6em"
    folder-tab:
        backgroundColor: "{colors.manila}"
        textColor: "{colors.ink}"
        rounded: "{rounded.folder-tab}"
        padding: "0.35rem 1.1rem 0.45rem"
    drawer:
        backgroundColor: "{colors.paper-old}"
        textColor: "{colors.ink}"
        rounded: "{rounded.drawer}"

---

# Design System: Eisora

This file records what Eisora's web surfaces share, taken from the code on 2026-12-25. The code is the source: when a value here and a value in a stylesheet differ, the stylesheet is right and this file is stale. The shared tokens live in the `@theme` block of [the landing stylesheet](apps/landing/src/styles/app.css) and are copied into [the dashboard's](apps/dashboard/src/styles/app.css); `apps/dashboard/tests/jsdom/theme.test.ts` fails if the two copies part.

Places where the surfaces disagree are listed in [the last section](#cross-surface-disagreements), not smoothed over here.

## Overview

**Creative North Star: "The Returned Draft"**

Eisora looks like a thesis chapter an advisor has handed back. Printed serif text sits on cream paper, the paper lies on a darker desk, and someone has been through it with a pen. The audience has been handed that page and dreaded it. The product is what removes the dread, so the pen marks always lead somewhere: a red question gets a blue answer.

The world is made of things that could be on that desk: sheets, tape, folder tabs, a rubber stamp, a highlighter, a filing cabinet. An object earns its place by doing the job it does in life. A tab names a section, a strike-through removes, a stamp confirms. The dark developer-tool page was considered and rejected, because it speaks to people who already read MCP documentation and these readers do not.

The voice is plain and in the second person. It says what is true today, names what an action does and does not do, and claims nothing about Zotero's approval. It uses no exclamation marks and does not join phrases with a middle dot.

**Key Characteristics:**

- Cream paper on a tan desk, in light mode only.
- One printed serif for everything read, one handwritten face for everything the page says in the margin.
- Red pen and blue pen as the only two accents.
- Sheets rest slightly crooked; text and forms stay easy to use.
- Motion is quick and physical, and every bit of it can be turned off.

### Where the surfaces differ on purpose

A polish pass keeps these differences. They follow from what the visitor is there to do.

| Surface                       | Mode     | What leads                                                                           | What it holds back                                                                           |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Landing homepage              | Persuade | Display type up to 4.7rem, a 88rem canvas, working demos, scroll reveals, a 3D stack | Nothing on it is needed to understand the page if the motion or the 3D is withheld           |
| Dashboard                     | Operate  | One 44rem ruled sheet, drawers whose tabs state the answer while shut                | No scroll reveals, no drawn-in strokes, no sheet that leans toward the pointer               |
| Privacy and terms             | Read     | One sheet of prose at 1.0625rem on 1.75, a contents list in the margin               | No bullet lists, and one to three highlighted sentences a page                               |
| Receipt                       | Read     | The amount, a facts table, a thank-you; the page is also the printed document        | No ruled lines behind the figures, no tilt, and in print no desk, shadow or controls         |
| Consent and unsubscribe pages | Operate  | One decision on one card                                                             | No script and no webfont; the consent page's policy (`default-src 'none'`) lets nothing load |
| Mail                          | Read     | A 560px sheet with a manila header band and a short red rule                         | Inline styles only, system fonts only, no custom properties, no tilt                         |

## Colors

Paper, ink and two pens: warm neutrals carry the page, and colour means somebody wrote something.

### Primary

- **Red Pen** (`red-pen`, #bf352b): the reviewer's hand. It marks what wants a person's attention: a margin question, the main action, a refusal, a destructive step. It also draws the wordmark's caret, the squiggle under a heading, the scrollbar thumb and the text selection.

### Secondary

- **Blue Pen** (`blue-pen`, #25408a): the answer. It marks what is settled or helpful: a citation, a granted permission, a field's label, the meter's fill, the focus outline, and the underline beneath most links.

### Tertiary

- **Highlighter** (`marker`, #ffe566): drawn behind words, never used as a text colour. For the sentence a reader must not miss.
- **Manila** (`manila`, #e3c887) and **Manila Edge** (`manila-deep`, #cfae63): folder tabs, drawer titles, the mail's header band; the darker one is the tab's border and the rule under the masthead.

### Neutral

- **Desk** (`desk`, #d8d1bd): the page background, on `<html>`, and the browser's theme colour.
- **Desk Shadow** (`desk-deep`, #c6bda3): the masthead bar, the scrollbar track, the hairline around a mail.
- **Paper** (`paper`, #f8f5ec): the sheet that content sits on, and text on a filled button.
- **Old Paper** (`paper-old`, #efe9d8): a second sheet, a drawer, the donation panel, a slip holding an address.
- **Ink** (`ink`, #1d1b18): body text, headings, field underlines, drawer borders.
- **Soft Ink** (`ink-soft`, #4a463f): secondary text. Lighter tints of ink are for rules and decoration.

Measured contrast of the token pairs (WCAG 2 ratio of the flat hex values, before the paper grain):

| Text       | On paper | On old paper | On desk | On desk shadow | On manila |
| ---------- | -------- | ------------ | ------- | -------------- | --------- |
| `ink`      | 15.76    | 14.17        | 11.27   | 9.17           | 10.54     |
| `ink-soft` | 8.60     | 7.73         | 6.15    | 5.01           | 5.75      |
| `red-pen`  | 5.12     | 4.61         | 3.66    | 2.98           | 3.43      |
| `blue-pen` | 8.84     | 7.95         | 6.32    | 5.14           | 5.91      |

### Named Rules

**The Two Pens Rule.** Red asks, blue answers. If a new element is neither a request for attention nor an answer, it is ink.

**The Red Stays on Paper Rule.** Red pen passes 4.5:1 on paper and old paper only. On the desk, the masthead bar or manila it is for marks and large lettering, not for small text.

**The One Highlighter Rule.** The highlighter goes on the sentence that matters most. The legal pages allow one to three a page, and a test holds the count.

## Typography

**Display and Body Font:** Libre Caslon Text (then Iowan Old Style, Palatino Linotype, Georgia, serif), in 400, 700 and 400 italic
**Pen Font:** Reenie Beanie (then Segoe Print, Bradley Hand, cursive)
**Code Font:** the system monospace (ui-monospace, then SF Mono, Cascadia Mono, Menlo, Consolas)

The serif is the printed chapter; the pen is the person who marked it. Both webfonts are self-hosted by the landing page and the dashboard, so neither asks a third party for a font. Consent, unsubscribe and mail load no font and use an old-style system serif.

### Hierarchy

- **Display** (700, `clamp(2.5rem, 5.3vw, 4.7rem)`, 0.98): the homepage's one headline.
- **Headline** (700, `clamp(2.2rem, 4.8vw, 4.2rem)`, 1.02): homepage section headings.
- **Headline, Operate** (700, `clamp(1.9rem, 4.4vw, 2.9rem)`, 1.05): the dashboard's one heading per page.
- **Headline, Read** (700, 2.4rem, 3rem from `sm`, 1.08): the legal pages' titles; their sections are 1.65rem.
- **Title** (700, 1.2rem to 1.3rem): a panel, a confirmation, a group inside the dashboard.
- **Body** (400, 1.0625rem, 1.7): the base on `<body>`. Lead paragraphs run from 1.1rem to 1.2rem. Dashboard prose is capped at 36rem (`max-w-xl`), landing lead text at 34rem to 42rem.
- **Secondary** (400, 0.95rem, soft ink): help under a field, a summary, a date.
- **Pen Action** (2rem, or 1.5rem small, 1): the words in a button.
- **Pen Label** (1.6rem to 2rem, 1): a field's label, a margin heading, an aside. Reenie Beanie is small and light for its size, so shared pen text is not set below 1.2rem.
- **Code** (0.95rem to 1.05rem in the dashboard, 0.75rem to 1.125rem in the landing demos): keys, tokens, addresses to copy, tool names.

Headings use `text-wrap: balance` and paragraphs use `text-wrap: pretty`.

### Named Rules

**The Pen Is Never Data Rule.** The handwritten face is for the page's own words. Anything a person reads letter by letter, such as an email address, a key or an invoice number, is set in the serif or the code face.

**The Printed Chapter Rule.** Serif for what is read, monospace only for what is copied or typed exactly. Monospace is not a style.

## Layout

Content sits on sheets, and sheets sit on the desk. The masthead and the foot of the page run to 88rem wherever they appear, with 1.25rem of side padding, 2.5rem from `lg`.

- **Homepage:** an 88rem canvas of two-column sections (stacked below `lg`), 4rem of vertical padding, 6rem from `lg`.
- **Dashboard:** one 44rem column. The left gutter holds the cabinet and the bottom right corner holds the donation button, whose inset (`--donate-inset`, `clamp(1.5rem, 4vw, 3rem)`) the foot of the page also reserves.
- **Legal pages:** a 65rem container; from `lg`, a 16rem contents margin, a 3rem gap and the sheet.
- **Fallback pages:** 48rem.
- **Consent:** a 34rem card. **Unsubscribe and mail:** a 560px card.

Spacing uses Tailwind's 0.25rem steps; there are no named spacing tokens. A sheet's usual padding is 1.5rem at the sides and 2.5rem from `sm`, with 2.5rem above and below. Within a sheet, groups are separated by a dashed rule or 2rem of space.

Breakpoints are Tailwind's defaults (`sm` 40rem, `md` 48rem, `lg` 64rem, `xl` 80rem). The dashboard adds 30rem, where a drawer's tab goes from two rows to one, and 69rem by 32rem, the smallest window that shows the cabinet.

A row that holds a pair of ways out keeps both on one line and wraps only when the sheet is too narrow. In that row leaving stays at the right edge, wrapped or not.

## Elevation & Depth

Depth is paper on a desk. Shadows are warm brown, soft and low, as if one lamp hung above. A grain texture (`--grain`) covers the desk and plain sheets. Layers above the page are few: the masthead on the landing pages, the cabinet and the donation panel on the dashboard.

### Shadow Vocabulary

- **Sheet** (`0 1px 0 rgb(0 0 0 / 0.06), 0 18px 30px -12px rgb(70 48 12 / 0.38), 0 3px 8px rgb(70 48 12 / 0.14)`): every sheet.
- **Tape** (`0 1px 3px rgb(70 48 12 / 0.22)`): a strip of tape.
- **Sticky note** (`0 10px 16px -8px rgb(70 48 12 / 0.45), 0 1px 2px rgb(70 48 12 / 0.2)`): the landing page's note.
- **Printout** (`0 12px 20px -10px rgb(70 48 12 / 0.35), 0 1px 2px rgb(70 48 12 / 0.15)`): the tractor-feed strip in the library demo.

### Motion

Things on the desk are put down, not faded in. The scale is `--dur-tick` 140ms, `--dur-fast` 240ms, `--dur-base` 420ms and `--dur-slow` 560ms, and tests hold it as a ceiling. Only the landing page's sticky note and paper clip loop.

- `--ease-spring` overshoots by about 14% and settles. It is a `linear()` curve, with `cubic-bezier(0.34, 1.56, 0.64, 1)` where that is missing.
- `--ease-out-expo` (`cubic-bezier(0.16, 1, 0.3, 1)`) is for a panel arriving or a drawer opening.
- `--ease-snap` (`cubic-bezier(0.2, 0.9, 0.1, 1)`) is for a stamp striking or ink being drawn.

On the landing page and the dashboard, motion is on unless the system asks for less, and the switch in the foot of the page overrides either way. The consent page follows the system setting. Content that animates in must be complete with motion off and with script off.

Three.js scenes (the paper stack, the contents scroll's rollers, the cabinet) are decoration drawn beside or over real HTML. They are `aria-hidden`, take no focus, and are withheld whole rather than degraded.

### Named Rules

**The One Lamp Rule.** Every shadow is soft, brown and falls below its object, as if from the same lamp.

**The Hold Still Rule.** A surface someone is typing into does not move. Dashboard sheets never lean toward the pointer, and a landing sheet lies flat while a field inside it has focus.

**The Withheld, Not Degraded Rule.** If a decoration cannot run well, it is absent and takes no room. The controls it decorates stay.

## Shapes

Paper is cut square: sheets, notes and panels have no corner radius. Roundness belongs to things that are round or drawn by hand, such as the uneven button ring, a switch, a folder tab's top corners (0.7rem) and a stamp's border (6px).

Sheets rest at a small angle, set by `--tilt`. Landing sheets turn up to 1.6deg either way, the dashboard's working sheets 0.5deg or less, and the receipt and the legal sheets lie flat. The foot of the page and the breaks inside a dashboard sheet use a 2px dashed ink rule at 30%; rows of data use a 1px solid rule at 20% to 30%.

Marks are SVG strokes with round caps and joins, about 3 to 4 units wide, in `currentColor` and hidden from assistive technology: tick, squiggle, caret, arrow, circle, strike, stet, dele. They are never glyphs or emoji. Strike means recoverable, stet means restored, dele means gone for good.

## Components

### Buttons

A button is a word the reviewer circled.

- **Shape:** two uneven rings, 3px solid outside the words and a 2px ring at 55% opacity around it, turned -2deg. The ring must enclose its words at every label length.
- **Default:** red pen on transparent, 2rem pen lettering, `0.35rem 1.5rem 0.5rem`. The one main action on a page uses this size.
- **Small** (`pen-button-small`): 1.5rem lettering, `0.2rem 1rem 0.35rem`. For actions inside a sheet or drawer.
- **Blue** (`pen-button-blue`): the safe or restoring action, such as stet or Try again.
- **Hover:** fills with its own pen colour, words turn to paper, grows to 1.1 and straightens. **Active:** 0.9 with a counter-turn. **Focus:** the page's focus outline. **Disabled:** 55% opacity in the dashboard.
- **Quiet action:** an underlined text button in the serif, for backing out or leaving (Keep it, Sign out).

### Links

Ink or soft ink with a 2px blue underline, offset 4px. The words turn blue on hover in legal prose.

### Fields

A line to write on: no box, transparent background, a 2px ink rule underneath, monospace for keys and codes and serif for a name. The label is above in blue pen at 1.6rem to 2rem, help is below in soft ink, and an error is a red sentence with `role="alert"`. Autofill keeps the paper colour.

### Sheets

The only container for page content. Plain (paper with grain), old (a second sheet) or ruled (blue lines at 16%, 2.04rem apart, in place of the grain). Tape holds one or two corners.

### Drawers

The dashboard's disclosure, a native `<details>`: old paper, a 2px ink border, a 4px radius, and a manila title tab in blue pen. The shut tab always shows the answer (`38% used, resets in 3h`). Hover tints it with the highlighter at 28%. It opens in 420ms on `--ease-out-expo`.

### Navigation

The masthead is a `desk-deep` bar with a 2px `manila-deep` rule: the wordmark in bold italic serif with a red caret, then the page's own tools on the right. Landing and legal pages keep it stuck to the top and use folder tabs, which share a baseline; the current tab stands taller. The dashboard's masthead scrolls away and names the signed-in account.

### Stamp

A 4px double border, bold uppercase serif tracked at 0.14em, turned -8deg and multiplied into the paper. It states a settled fact (Connected, Open now) and strikes once in 460ms.

### Meter

A native `<progress>`: old paper in a 2px ink border with a blue fill, up to 28rem wide and 0.9rem tall. It always has the figure in words beside it.

### Focus

The shared outline is 3px dashed blue pen, 4px away from the element.

## Do's and Don'ts

### Do:

- **Do** take colours, fonts, easings and durations from the tokens. Where custom properties cannot be used, copy the hex from [the mail palette](packages/core/src/mail-templates/palette.ts).
- **Do** change a shared token in the landing and dashboard stylesheets together, then in the mail palette and the consent page.
- **Do** put page content on a sheet, and put a secondary offer in space the content does not need.
- **Do** say what an action does and what it leaves alone, next to the action.
- **Do** keep a tilt, delay or angle in a class (`[--tilt:-0.5deg]`). The landing page and the dashboard forbid inline `style`.
- **Do** build new motion with its reduced-motion and no-script states in the same change.

### Don't:

- **Don't** use the pen face for an address, a key, an amount or a paragraph.
- **Don't** add a third accent colour, a dark developer-tool look, decorative gradients or a row of feature cards.
- **Don't** set small red text on the desk, the masthead bar or manila.
- **Don't** fade text that has to be read. Soft ink is the quiet text colour, and it passes AA on every surface above.
- **Don't** put a middle dot between phrases, and don't use emoji or text glyphs as marks.
- **Don't** run an animation longer than 560ms or add another loop.
- **Don't** let a decoration's fallback take a control away with it.

## Cross-surface disagreements

Input for the polish runs. These are observations from the code on 2026-12-25; nothing was changed. Each names where to look, and a suggested direction only where the code already contains the argument for one.

### Server-rendered pages

1. **The unsubscribe page has its own palette.** `apps/mcp/src/email-unsubscribe.ts` uses #ece6d8 for the desk, #fbf8f1 for the paper, #d8d0be for the border and #f4efe2 for the button. The tokens are #d8d1bd, #f8f5ec, #c6bda3 and (nearest) #efe9d8. Only the ink matches.
2. **Four system serif stacks.** The apps fall back through Iowan Old Style, Palatino Linotype and Georgia. Consent adds Palatino, mail adds Palatino and Times New Roman, and unsubscribe starts at Georgia, so it alone skips the old-style faces.
3. **Three kinds of button.** The apps circle a word in red. Consent has 2px-radius rectangles with a solid blue Allow and a #1c3270 hover that is not a token. Unsubscribe has a 1px ink box with no hover or focus style.
4. **The main action changes colour.** It is red in the apps and blue on the consent page, where red marks the write permission instead.
5. **The consent card is built differently.** It has a 2px radius, ink-coloured shadows, a gradient desk without grain, and one opaque manila strip at the top centre. App sheets are square, with brown shadows, a grained desk and translucent yellow tape at the corners. Unsubscribe has no shadow or tape; mail has a manila band and pale ink-coloured shadows.
6. **Heading weight.** Unsubscribe and mail use 600, which the self-hosted serif does not include. The apps and consent use 700.
7. **Line height and measure.** Body line height is 1.7 in the apps, 1.55 on consent, 1.6 on unsubscribe and 1.62 in mail. Consent is 34rem wide; unsubscribe and mail are 560px.

### Landing and dashboard

8. **The button ring's radii differ.** Landing uses percentages; the dashboard moved to fixed lengths on 2026-12-21 (commit 2a955f3) because percentages curve the ring into a long label. The same fault is possible on landing's small buttons, which reuse the percentages. The dashboard's comment on `.pen-button-small` still describes the percentages.
9. **Disabled buttons.** The dashboard dims them to 55%. Landing has no disabled style for `.pen-button`, and no disabled `.pen-button` today.
10. **Focus has several forms.** Shared: 3px dashed blue at 4px. Drawer tabs and the donation panel: 3px solid blue at 2px. Sign out and Delete account: a 2px outline, blue and red. Dashboard fields remove the outline and turn the underline blue. Landing fields keep it and turn the underline red. Consent: 3px solid ink at 3px.
11. **Field labels.** Dashboard labels are blue pen. The library demo's label is red pen, and the safety demo's is serif in soft ink.
12. **Link underlines.** The support, privacy and terms links in the page footers use the browser's plain underline; most others have the 2px blue one.
13. **The spring's job.** Dashboard comments say the one spring belongs to buttons, but `--animate-rise` uses it for every phase change and for the deletion panels. Landing uses it for reveals, tabs and notes as well.
14. **Durations off the scale.** The motion switch uses 150ms, the safety demo's switch 300ms and the works-cited filter 500ms. Classes with only `transition-colors` take Tailwind's 150ms.
15. **A hard shadow.** The donation panel has `4px 4px 0` in solid ink, the only hard-edged shadow in the stylesheets.
16. **Colours outside the palette.** The dashboard's donation note and badge use four golds: rgb(199 162 77), rgb(176 141 52), rgb(154 122 43) and rgb(112 86 24). Landing uses #ffe978 and #3a3320 (sticky note), #f0d894 (active tab), #f1efe6 (printout), #f4eedd and #ebe3ce (contents scroll), and #8c8f96, #d7d9de and #7a4b1c (clip and coffee ring).
17. **Type sizes have no scale.** Component classes hold 36 distinct fixed rem sizes on landing and 18 on the dashboard, many 0.02rem to 0.05rem apart.
18. **Rule strength varies.** Ink rules appear at 20%, 25%, 30% and 40% with no stated difference in meaning.
19. **Skip link.** The landing and legal pages have one. The dashboard does not.

### Accessibility, by calculation

20. **The donation note's kicker fails contrast.** `.thanks-kicker` is rgb(154 122 43) at 0.72rem on old paper: 3.33:1, where 4.5:1 is the AA minimum.
21. **The Open now stamp fails on the masthead.** Red pen at 0.7rem on `desk-deep` comes to about 3.9:1 with its multiply blend, and 2.8:1 without it.
22. **Faded text on landing.** The works-cited numbers are soft ink at 60% (3.08:1 on paper) at 1.5rem pen lettering. Unanswered footnote numbers are at 40% (2.01:1).
23. **Small buttons are under 44px.** `.pen-button-small` works out at 38.8px tall for one line, not counting the outer ring; the full size is 51.6px. The dashboard's Sign out and Delete account already ask for 44px.

### Documents behind the code

24. **The landing surface brief is out of date.** `apps/landing/.impeccable/surfaces/src-routes-index-tsx.md` still describes joining an interest list, a service that is not open and an undecided name. The page signs people in.
25. **A stale comment.** `DonateFab.tsx` says nothing in it animates; `.donate-panel` arrives with `--animate-sheet`.

### Not checked by rendering

No page was opened for this document. Still to be seen in a browser: how the ruled lines (2.04rem apart) sit against 1.7 line height text, whether landing's rings touch their longest labels, contrast over the grain and the parchment, how the system serif stacks look on each platform, and every responsive and print layout.
