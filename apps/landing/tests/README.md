# apps/landing — tests

Plain-node Vitest, not workerd: nothing here touches a binding, so the Workers runtime would only slow it down. Files are `tests/**/*.test.ts`.

| File               | What it pins                                                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `tools.test.ts`    | The page's twenty tool names match `apps/mcp/src/tools.ts`, with twelve read and eight write                                        |
| `library.test.ts`  | Library selection follows the Worker's resolution order and refusal text                                                            |
| `safety.test.ts`   | Permanent delete needs the exact key, trash and restore round-trip, the write switch stops writes                                   |
| `interest.test.ts` | Email validation, and that an unwired list reports "not connected" instead of success                                               |
| `deploy.test.ts`   | The Worker declares no binding and serves only the product host; the workflow pins its actions and keeps credentials out of `check` |

A test of the page's copy against the Worker is the point of this folder: when the Worker's rule moves, one of these fails.
