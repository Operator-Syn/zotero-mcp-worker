/**
 * The generated `worker-configuration.d.ts` declares the vars, the KV and D1
 * bindings and the required secrets. This file adds the compile-time shape of
 * the migrations the tests read as text, which Wrangler does not know about,
 * and the two Mailjet secrets, declared here as `apps/mcp/src/env.d.ts` declares
 * them so typecheck does not depend on generation order.
 */
interface Env {
  /**
   * The Mailjet pair `@zmcp/core`'s mailer builds its Basic header from. The first
   * sign-in sends the welcome (issue #249), so they are REQUIRED here too
   * (`secrets.required` in `wrangler.jsonc`). Set with `wrangler secret put
   * MAILJET_API_KEY` and the same for `MAILJET_SECRET_KEY`, on `zotero-mcp-auth`.
   */
  MAILJET_API_KEY: string;
  MAILJET_SECRET_KEY: string;
}

declare module '*.sql?raw' {
  const content: string;
  export default content;
}
