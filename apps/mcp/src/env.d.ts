/**
 * Secret bindings. `wrangler types` covers the plain vars, but secrets are only
 * emitted when the schema knows about them, so they are declared here to keep
 * typecheck independent of generation order.
 *
 * This file is a script, not a module: ambient `declare module` blocks only
 * work there. `interface Env` merges with the generated declaration.
 */

interface Env {
  ZOTERO_API_KEY: string;
  /** Retired in production. Read only when `TENANCY_MODE=off`, which is local development. */
  MCP_AUTH_TOKEN?: string;
  /** The page renderer's `X-Render-Token`. Set with `wrangler secret put RENDER_TOKEN`. */
  RENDER_TOKEN: string;
  /**
   * The versioned AES-GCM master keyring the tenant gate decrypts with: a JSON
   * object mapping key version to a base64-encoded 32-byte secret, e.g.
   * `{"1":"<base64>"}`. Set with `wrangler secret put ZOTERO_KEYRING`.
   */
  ZOTERO_KEYRING: string;
  /**
   * PayPal webhook verification. The API base is a plain var
   * (`https://api-m.paypal.com`); the client id/secret mint the
   * client-credentials token and the webhook id binds the postback to this
   * endpoint's registered webhook. Set the three secrets with
   * `wrangler secret put PAYPAL_CLIENT_ID` and the same for `_SECRET` and
   * `_WEBHOOK_ID`.
   */
  PAYPAL_API_BASE: string;
  PAYPAL_CLIENT_ID: string;
  PAYPAL_CLIENT_SECRET: string;
  PAYPAL_WEBHOOK_ID: string;
  /**
   * The Mailjet API key and secret `@zmcp/core`'s mailer builds its Basic header from.
   * REQUIRED: a mail is sent on every key added or removed, so a deployment
   * without them must refuse to deploy (`secrets.required` in `wrangler.jsonc`)
   * rather than quietly send nothing. Set with `wrangler secret put
   * MAILJET_API_KEY` and `wrangler secret put MAILJET_SECRET_KEY`.
   */
  MAILJET_API_KEY: string;
  MAILJET_SECRET_KEY: string;
  /**
   * The shared secret the landing deploy presents to `/notices/policy`. Not a
   * customer credential and not a tenant: it authorises one request that tells
   * connected customers the legal pages changed, and the per-tenant claim bounds
   * it to one notice per customer per published day. Set with
   * `wrangler secret put POLICY_NOTICE_TOKEN`, and the same value is the
   * `landing-production` secret of that name.
   */
  POLICY_NOTICE_TOKEN: string;
  /**
   * The static shared secret Ko-fi carries in the body of every webhook delivery (`verification_token`).
   * Ko-fi signs nothing, so this is the whole credential of `POST /kofi/webhook`: it is compared in
   * constant time and the route refuses closed when it is absent or empty. REQUIRED, so a deployment
   * without it refuses to deploy. Set with `wrangler secret put KOFI_WEBHOOK_TOKEN`, from the token on
   * Ko-fi's webhook settings page.
   */
  KOFI_WEBHOOK_TOKEN: string;
  /**
   * The HMAC key the Worker derives a Ko-fi donation's redeem code with
   * (`HMAC-SHA-256(key, 'kofi-code:' ... + kofi_transaction_id)` in `@zmcp/core`). The code is
   * deterministic per payment, only its SHA-256 is stored, and the plaintext is returned only to the
   * token-authenticated `POST /kofi/code`. REQUIRED, so a deployment without it refuses to deploy. Generate
   * 32 random bytes as hex and set it with `wrangler secret put KOFI_CODE_KEY`.
   */
  KOFI_CODE_KEY: string;
  /**
   * The shared bearer token the n8n Ko-fi workflow presents to `POST /kofi/code`
   * (`Authorization: Bearer`, never in a URL), compared in constant time. It is not a customer credential
   * and names no tenant. REQUIRED, so a deployment without it refuses to deploy. Generate 32 random bytes
   * as hex and set it with `wrangler secret put KOFI_CODE_TOKEN`; the same value is the n8n workflow's
   * `KOFI_010_CODE_TOKEN`.
   */
  KOFI_CODE_TOKEN: string;
}

/**
 * A migration read as text at build time. Workerd has no filesystem, so the
 * gate test imports the same `.sql` files the deployment applies instead of a
 * paraphrase of the schema written into the test.
 */
declare module '*.sql?raw' {
  const content: string;
  export default content;
}

/** `wrangler.jsonc` read as text, so a test can read the cron trigger it declares. */
declare module '*.jsonc?raw' {
  const content: string;
  export default content;
}
