/**
 * The generated `worker-configuration.d.ts` declares the vars, the KV and D1
 * bindings and the two required secrets. This file adds only the compile-time
 * shape of the migrations the tests read as text, which Wrangler does not know
 * about.
 */
declare module '*.sql?raw' {
  const content: string;
  export default content;
}
