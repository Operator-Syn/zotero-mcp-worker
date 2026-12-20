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

**The page moves fast and lands hard (2026-12-20).** The first version ran 900ms fades with a 30px lift and 1.2s pen strokes, and read as calm. The page is a desk covered in paper being slapped down, so the motion is quick and physical.

- **One scale, in `src/styles/app.css`:** 140ms tick, 240ms fast, 420ms base, 560ms slow. Nothing is slower than 560ms except the idle loops (the sticky note bobs on 3.2s, flutters on 4.8s). `tests/motion.test.ts` holds the scale, so an edit cannot quietly slow it back down.
- **One spring, `--ease-spring`:** a `linear()` curve that overshoots about 14% and settles, with a cubic-bezier of the same character where `linear()` is missing. Reveals, buttons, spines, tabs and notes use it. Measured on the live page: a reveal is fully opaque in about 260ms (it was 590ms) and the lift overshoots zero.
- **Reveals come from a direction.** `Reveal` takes `from`: `below` (64px, scale 0.93), `left` or `right` (96px with 3.5deg of rotation). Sheets alternate down the page so the eye keeps moving. Stagger is 60 to 70ms per item.
- **Hits have weight.** Stamps start at 3.6x and rotated, strike under size, overshoot and settle in 460ms. Pen strokes draw in 460ms. Buttons grow to 1.1x on hover and press down to 0.9x with a counter-rotation.
- **Sheets lean toward the mouse.** `useTilt` leans a sheet up to about 2deg toward a mouse pointer (`src/lib/tilt.ts` holds the maths, tested) and springs it flat on leave. Mouse only; a finger drag is a scroll. It holds flat while a field inside the sheet has focus, so typing never chases a moving line. Reduced motion turns it off.
- **Motion is on by default, with a switch in the foot of the page.** The visitor's choice (`on` or `off`, kept in `localStorage` under `eisora-motion`) always wins. With no choice, motion is on unless the system asks for less, and that one case stays off: forcing motion on over a vestibular setting is the page being unkind. A visitor who chose `on` over a system request gets motion; the switch says "following your system setting" while no choice is made. `src/lib/motion.ts` holds the rules, `useMotion` mirrors a stored choice onto `<html data-motion>` after hydration (never before, so no hydration mismatch), and the stylesheet keys its reduced-motion rules on `html:not([data-motion="on"])` inside the media query and on `html[data-motion="off"]` outside it. `tests/motion.test.ts` requires the two blocks to be identical. A stored `off` shows one frame of motion before hydration applies it; fixing that would need an inline script that mutates `<html>` before React owns it, which this page does not do.
- **Furniture sits inside its parent's padding.** The paper clip on the draft sheet straddles the top edge and ends inside the sheet's 2.5rem top padding, so it never lands on the header row at any width; the header gap and tracking tighten below `sm` so the chapter line wraps instead of reaching the clip. The "Beta" note is sized to its word (`w-fit`) with its container, so the red burst stays on its corner.
- **Three.js was first left out, then chosen (2026-12-20).** The first pass kept the page flat: paper, ink and tape are things CSS already draws, and a 3D engine would add weight and a client-only canvas for no new idea. The owner then chose one place where depth earns its cost, the scroll-driven paper stack below, so this is superseded by [The paper stack](#the-paper-stack). The reasons for caution still hold and are written into the rules there.
- **The fallbacks travel with the speed.** Every property the hidden reveal state sets (opacity, translate, rotate, scale) is lifted under `prefers-reduced-motion` and, with script off, by `NO_SCRIPT_CSS` in `src/lib/noScript.ts`. The motion test derives the property list from the CSS, so adding a property to the hidden state without lifting it fails the suite. This caught a real defect: adding rotate and scale to the reveal would have left every reveal tilted and shrunk with script off.
  **Motion replays.** A reveal, a pen stroke and the hero's moment play every time the reader scrolls back to them, not once per page load. The reader should never need a refresh to see them again.

- An element counts as entered when it crosses the threshold inside the viewport shrunk by its bottom margin, so a reveal starts when it can be seen.
- It resets only once it is fully outside the viewport (a second observer, whole viewport, threshold 0). Nothing un-draws in front of the reader, and hovering at the edge cannot make it flicker. One observer cannot do both: resetting on the shrunk viewport would un-draw an element that is still partly visible.
- The hero goes back to unsourced when it has fully left the screen, and its first note answers itself again on return. A note the reader resolved by hand resets too.
- The demos keep their state. Typed text, struck items and the writes switch are the reader's own input, so scrolling away never wipes it; their own small animations replay because they are keyed to state changes.
- Where it lives: `src/lib/watchInView.ts` (the rule, tested in `tests/watchInView.test.ts`), wrapped by `src/hooks/useInView.ts`. There is no "once" option on purpose: a page that plays a motion once feels broken on the second visit.

**Folder tabs end on one baseline.** An inactive tab is shorter and the active one stands taller; all of them end on the rule below. Never push a tab down with `translate` to look inactive: a translate does not move the layout box, so the tab hangs below the rule and floats over the page (seen on the section nav, 2026-12-20). The parent aligns bottoms with `items-end`.

## Open

The real endpoint (the product name, Eisora, is settled), the terms and privacy pages, and the interest-list backend. The first three are in `PRODUCT.md`. The last is `INTEREST_LIST_ACTION` in `src/content/site.ts`.

## The paper stack

A stack of six 3D sheets of paper sits behind the page and moves with the scroll: the sheet for the beat you are reading comes forward, the ones still to come pile up behind it, and the ones already read curl, spin and fly off to their side. It is a flourish on the "returned draft" idea, never content: the page is complete without it and is exactly the page described above when it does not run.

**Decision record.** The owner picked this over a curling hero sheet and a cursor-driven ink shader, knowing it was the largest and riskiest option: it is tied to scroll position, needs care on phones, and every effect needs a fallback.

**Where each piece lives.**

- `src/lib/stack.ts` is the maths and the decision: where each sheet goes for a scroll position (`beatPosition`, `focusFor`, `sheetPose`), whether to run at all (`whyNot3d`), how a sheet eases (`damp`, `settled`) and the pixel budget (`pixelRatioFor`). Pure, no DOM and no three.js, held by `tests/stack.test.ts`.
- `src/three/` is the only place the three.js package may be imported. `tests/threeBoundary.test.ts` holds that.
- The page marks its beats with `data-beat` (the hero, each step of how it reads, then each later section). The scene measures their middles once on resize, never per frame.

**Rules.**

- **The Worker must not carry three.js.** Measured on this build: reachable from the server build, three adds a 1.9 MB chunk (373 kB gzipped) to a 786 kB Worker; behind `import.meta.env.SSR` the Worker is byte-for-byte unchanged. So anything outside `src/three/` reaches it only through a dynamic import in a file that tests `import.meta.env.SSR`, or `import type`.
- **It is withheld, not degraded.** `whyNot3d` says no for reduced motion or the motion switch off, no WebGL2, save-data, 2 GB of memory or less, or 2 threads or fewer. Then no canvas exists and the page is the plain page. A lost WebGL context removes the canvas the same way. It used to say no under 768 px as well; phones get the portrait layout instead.
- **It costs nothing until wanted.** The chunk is requested as soon as the page has hydrated and `whyNot3d` allows it, never earlier and never for a visitor who has turned motion off (the hydrating render assumes motion is on, so the decision waits for `useMotion().ready`). It used to wait for `requestIdleCallback`, but this page is never idle (the note bobs, strokes draw, sections reveal), so the request sat behind a two second timeout. It also no longer probes WebGL2 by creating a context: that blocked the main thread for about 1.2 s inside the hydration commit on a cold load, delaying the whole page. The renderer makes the one context, and a refusal withholds the stack as `load-failed`. On a fast machine the stack is visible at a median 365 ms instead of 639 ms; on a throttled phone profile (4x CPU, 4G) the median is unchanged at about 2.6 s, where download, parse and the first build dominate. The canvas fades in over `--dur-base` on its first frame, with named imports so it tree-shakes. Budget: the lazy chunk at or under 130 KiB (133,120 B) at `gzip -9`; measured 130,376 B, which is 376 B over a decimal 130,000 and is the floor three's `WebGLRenderer` sets (stubbing the texture module only reached 129,480 B). The whole package imported as a namespace is 187 kB, which is why that form is out. The loop idles once every sheet has settled and the pointer is still, and wakes on scroll, pointer or resize; it stops while the tab is hidden.
- **Motion is the visitor's.** The motion switch and the system request both stop it, live: switching off removes the canvas and disposes the scene, switching on starts it.
- **It sits behind the content and cannot be touched.** A fixed full-viewport canvas under the page, `pointer-events: none`, `aria-hidden`; it adds nothing to reading order and takes no focus.
- **Hydration is untouched.** The server and the first client render emit the same empty marker; the canvas is created in an effect.

**Verifying it.** Headless Chromium has WebGL2 through SwiftShader (software), enough to screenshot the real scene at every width and to read state from the marker (`data-paper-stack` is `pending`, `loading`, `running`, `idle` or `withheld`, and `data-paper-stack-reason` says why when withheld: a `whyNot3d` reason, `context-lost` or `load-failed`), but frame rates measured there are pessimistic. Real-device frame rate is not claimed.

**Verified on the build (2026-12-20, dev server, SwiftShader).** Worker bundle 786,064 B, byte-identical to before three.js. Withheld pages differ from a build without the component by 0 px at 390 px wide, at 1440 px under reduced motion, and with the motion switch off. Awake at five widths from 768 to 1920. Idle after two quiet seconds (0 frames). The red-pen alpha is capped at 0.27 and pinned by a test, since an independent review found the suite stayed green with the cap at 0.95. Not verified: real-GPU frame rate, Safari, Firefox, touch input, the hidden-tab pause, and the production build in a browser (its size was measured, its pixels were not).

**Phones and narrow screens (2026-12-20).** The first version withheld the stack under 768px on the argument that a narrow screen has no room to show it. The owner overruled that: phones should not miss out. The width floor is gone (`MIN_VIEWPORT_WIDTH`, the `narrow-viewport` reason and the viewport field of `Environment` no longer exist), and the same checks decide on every screen: motion, WebGL2, a data-saver request, and weak hardware. The argument was right about one thing, though: the sheet positions scale with the viewport's aspect, so on a portrait phone they sit behind the content and show nothing.

**The portrait layout (2026-12-20).** `src/lib/stackLayout.ts` turns an aspect into the silhouette the scene draws: the phone's own numbers at and below aspect 0.5, the desktop's at and above 1.33, and a smooth blend between, `layoutFor(aspect)`. Four of the thirteen fields differ, and each answers the narrower frame: the pile is held together (`pull` 0.1 against 0.18), it leans further (`restTilt` 0.28 against 0.12), it sits further from the middle (`xFocus` 1.2 against 0.78) and it turns less toward the side (`yaw` 0.1 against 0.18). The other nine fields are the desktop's. The scale is not one of them: the scene multiplies every sheet by `layoutFor(...).scale`, which is 0.5 on a phone against 1.05. `tests/stackLayout.test.ts` writes both silhouettes out field by field, so a drift in either fails the build rather than shipping quietly.

The host is sized `h-lvh` and the canvas fills it through CSS, never through three.js: `renderer.setSize` is given `updateStyle: false`, so a host that changes height by less than the resize noise (a resized window, the on-screen keyboard) cannot leave a canvas box the size of the old one. `h-lvh` is the large viewport, which does not move when a URL bar slides, so the bar alone never changes the host. The device pixel ratio is held to 1.25 on a phone (`stackPixelRatio`), where `pixelRatioFor` would allow 1.5: at 390 × 844 with a ratio of 3 the canvas is 487 × 1055 = 513,785 pixels rather than 585 × 1266 = 740,610, and the sheets are soft paper at that size, so the difference is invisible and the fill rate is not.

The composition is checked rather than eyeballed: `tests/stackCrossing.test.ts` replays the pose maths on a software depth buffer and fails when two sheets swap depth order while they overlap on screen, which is what a sheet "cutting a corner off" its neighbour looks like. It sweeps the blend from aspect 0.7 to 1.6 and samples the phone end at a fine enough scroll to see a narrow window. Below aspect 0.25 it stops, and the edge is measured rather than assumed. The shipped phone layout is clean from 0.248 up at scroll steps down to 0.0015625. Below that a read sheet's tilted corner is cut by the sheet two places behind it, in a swap window a few thousandths of a focus wide, so where the crossing appears depends on how finely the scroll is sampled: at a step of 0.003125 it still crosses at 0.244 and 0.246, and at 0.025 it crosses at every aspect from about 0.19 to 0.236 (four windows each, more further down). 0.25 is a 390 × 1560 window. The narrowest handset shapes are about 0.4 and none known to this project is below that, so what lies below is a tall, narrow desktop window. More drift moves the band down and does not remove it (drift 2.0 clears 0.2 and still crosses at 0.15; drift 8 clears 0.15 and still crosses at 0.05). A test holds both sides of the edge, so an improvement below it is noticed as well as a regression above it.

Real-device phone frame rate, battery and iOS Safari are not verified. The portrait composition was read on headless SwiftShader screenshots at phone viewports, not on a phone.
