# apps/landing — tests

Plain-node Vitest, not workerd: nothing here touches a binding, so the Workers runtime would only slow it down. Files are `tests/**/*.test.ts`.

| File                    | What it pins                                                                                                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools.test.ts`         | The page's twenty tool names match `apps/mcp/src/tools.ts`, with twelve read and eight write                                                                                                   |
| `library.test.ts`       | Library selection follows the Worker's resolution order and refusal text                                                                                                                       |
| `safety.test.ts`        | Permanent delete needs the exact key, trash and restore round-trip, the write switch stops writes                                                                                              |
| `signin.test.tsx`       | The call to action is a link to the dashboard origin the Workers trust, says the service is open to anyone with a Google account and a Zotero key, and no email field or interest list remains |
| `deploy.test.ts`        | The Worker declares no binding and serves only the product host; the workflow pins its actions and keeps credentials out of `check`                                                            |
| `watchInView.test.ts`   | An element reports in view on entering and out only once fully off screen, so motion replays                                                                                                   |
| `tilt.test.ts`          | The lean toward the pointer: centre flat, edge at the maximum, outside held, no divide by zero                                                                                                 |
| `motionChoice.test.ts`  | The motion switch rules: choice beats system, no choice follows it, garbage storage is no choice                                                                                               |
| `stack.test.ts`         | The paper stack's maths: scroll to beat to sheet pose, when the 3D is withheld, damping, pixel budget                                                                                          |
| `stackLayout.test.ts`   | The silhouette and canvas the scene gets from an aspect: the desktop and phone defaults written out, the blend, the CSS box rule                                                               |
| `stackCrossing.test.ts` | No two sheets pass through each other: replayed on a depth buffer across the phone end, the blend from 0.7 to 1.6, and the named wide aspects                                                  |
| `threeBoundary.test.ts` | three.js is imported only inside src/three, and only reached from outside through a guarded dynamic import                                                                                     |
| `motion.test.ts`        | The motion scale stays quick, and the reduced-motion and no-script fallbacks lift every property a reveal hides                                                                                |

A test of the page's copy against the Worker is the point of this folder: when the Worker's rule moves, one of these fails.
