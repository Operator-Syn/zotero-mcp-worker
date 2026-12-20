# apps/dashboard — tests

Vitest, in two projects (`vitest.config.ts`). `tests/workers/` runs in workerd, the runtime the page deploys to; `tests/jsdom/` runs in jsdom, because typing and clicking need a DOM, and it is also where the static checks of repository files live (it is plain node with a DOM added). The dashboard binds nothing, so neither project has a binding.

| File                       | Project | What it pins                                                                                                                                                                                                              |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workers/api.test.ts`      | workers | The client sends the cookie and `Accept: application/json` on every call, no query string anywhere, and the key only in the body of one POST; how each status reads                                                       |
| `workers/render.test.tsx`  | workers | The server render holds no form or field, says it is checking, and keeps a plain sign-in link for a visitor with script off                                                                                               |
| `workers/security.test.ts` | workers | Every Worker response carries the headers, with a per-request nonce; `connect-src` is the two origins from `origins.ts` and no wildcard; no `unsafe-inline`; the style hash is `NO_SCRIPT_CSS`; dev names the local hosts |
| `jsdom/page.test.tsx`      | jsdom   | The three states against a stubbed API: sign-in, the masked field and storage calls, a verbatim `422`, permissions and libraries, disconnect, no query strings                                                            |
| `jsdom/usage.test.tsx`     | jsdom   | The meter against a stubbed `/connect/usage`: the numbers sent, a second fetch after five seconds, the local countdown and its cleanup, a verbatim `{"error"}`, no inline `style`, and the render weight held to core's   |
| `jsdom/origins.test.ts`    | jsdom   | The page's origins match the Workers' dashboard allow-list in `packages/core/src/dashboard.ts`, and sign-in carries the right `return`                                                                                    |
| `jsdom/theme.test.ts`      | jsdom   | The palette, type, easing, motion scale and reduced-motion rules agree with `apps/landing`, the fonts are byte-identical, and the motion limits hold outright                                                             |
| `jsdom/workspace.test.ts`  | jsdom   | No binding, var or secret; one custom domain; not a scaffold; no test that cannot fail; no storage call outside the motion switch                                                                                         |

The return-URL allow-list and the CORS helpers are tested where the code is: `packages/core/tests/dashboard.test.ts`, `apps/auth/tests/connect.test.ts` and `apps/mcp/tests/connect.test.ts`.
