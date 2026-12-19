/**
 * Vite's `?raw` import of the D1 migration, used by the tests in workerd: there
 * is no filesystem there, so the schema is read as text at build time rather
 * than by reading a path at runtime.
 *
 * It lives beside the tests now that the schema tests do: this package owns
 * `migrations/`, so it owns the declaration that lets its own suite read them.
 */
declare module '*.sql?raw' {
  const content: string;
  export default content;
}

/**
 * The D1 binding the schema tests run against. `cloudflare:test` types `env` as
 * `Cloudflare.Env`, so the binding is declared by augmenting that namespace
 * here rather than by inheriting an app's generated declarations: this package
 * owns the schema, so it owns the binding its own suite needs.
 */
declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
  }
}
