/**
 * The OAuth provider library, loaded for Bun. This is the one file that imports it and the one that names the module
 * only the Workers runtime has (`tests/boundary.test.ts` holds both).
 *
 * `@cloudflare/workers-oauth-provider` is what `apps/auth` runs, and it needs no Cloudflare account or service: its
 * storage is a key-value object the host hands it (`./store.ts`), its crypto is WebCrypto, and its HTTP is `Request`
 * and `Response`. Written for Workers, it begins with one import Bun cannot resolve, and uses what it imports for a single
 * `instanceof` check on handler classes this server never passes: its first line takes `WorkerEntrypoint` from that module.
 *
 * So the module is supplied here, as an empty class, before the library is first imported. That is the whole of the
 * loading adaptation here; the one change to the library itself is the bun patch from issue #388 in the root
 * `patches/`, which `bun install` applies. The import is dynamic and comes after the registration for
 * that reason: a static import would load the library first. `tests/oauth-runtime.test.ts` proves in fresh processes
 * that the library does not load without this and does load with it, so a release that drops the import fails a test
 * (the stand-in is then dead code to delete), and one that starts to use the class for more fails it too.
 */

import type * as Provider from '@cloudflare/workers-oauth-provider';
import { plugin } from 'bun';

export type OAuthProviderLibrary = typeof Provider;

/** The library's types the rest of `src/oauth/` names. This is the only file allowed to import the package, even for types. */
export type {
  AuthRequest,
  ClientInfo,
  ConsentDescription,
  OAuthHelpers,
  PurgeResult,
  ValidatedAccessToken,
} from '@cloudflare/workers-oauth-provider';

let loaded: Promise<OAuthProviderLibrary> | undefined;

/** The library, loaded once. A failure to load is not retried: the server cannot sign anyone in without it. */
export function loadOAuthProvider(): Promise<OAuthProviderLibrary> {
  loaded ??= load();
  return loaded;
}

/**
 * The one message the library prints when it loads without a Workers compatibility flag: client ID metadata documents
 * stay off. They stay off here too, deliberately: that feature fetches a URL the client names, and the flag is what makes
 * such a fetch safe on Workers, so without it the library refuses to turn it on. The message names `wrangler.jsonc`,
 * which means nothing to someone running this server, so it is dropped and every other warning passes.
 */
const CIMD_NOTICE = 'CIMD (Client ID Metadata Document) is disabled';

async function load(): Promise<OAuthProviderLibrary> {
  plugin({
    name: 'workers-runtime-stand-in',
    setup(build) {
      build.module('cloudflare:workers', () => ({
        exports: { WorkerEntrypoint: class WorkerEntrypoint {} },
        loader: 'object',
      }));
    },
  });
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].startsWith(CIMD_NOTICE)) return;
    warn.apply(console, args);
  };
  try {
    return await import('@cloudflare/workers-oauth-provider');
  } finally {
    console.warn = warn;
  }
}
