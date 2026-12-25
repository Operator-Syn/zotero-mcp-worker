/**
 * Entry point: `bun src/index.ts`, or `bun run --cwd apps/selfhost start` from the repository root.
 *
 * Reads the environment (Bun also loads a `.env` beside the working directory), refuses to start on any problem
 * `loadConfig` finds, opens the object store (and, with Google sign-in, the sign-in state), starts the retention sweep
 * and the sign-in upkeep, and listens. Nothing here is printed that could be a secret: the startup line names the
 * address, the sign-in mode, how many accounts may sign in (never which), the write switch, the renderer's presence and
 * the store paths.
 */

import type { Authenticator } from './auth';
import { type Config, ConfigError, loadConfig } from './config';
import { createOAuthAuthenticator, type OAuthAuthenticator } from './oauth/authenticator';
import { startMaintenance } from './oauth/maintenance';
import { OAuthStore } from './oauth/store';
import { DirectoryObjectStore } from './object-store';
import { listen, MCP_PATH, type RunningServer } from './server';
import { startSweeper } from './sweep';

/** The startup line's words about how callers sign in; empty in the default bearer-token mode, whose line is unchanged. */
function signInSummary(config: Config, oauth: OAuthAuthenticator | null): string[] {
  if (config.oauth === null || oauth === null) return [];
  const accounts = config.oauth.allowedEmails.length;
  return [
    [
      `google sign-in at ${config.oauth.publicBaseUrl}`,
      `${accounts} allowed account${accounts === 1 ? '' : 's'}`,
      `static token ${oauth.accepts.staticToken ? 'accepted' : 'not accepted'}`,
      `sign-in state in ${config.oauth.stateDir}`,
    ].join(', '),
  ];
}

export async function main(env: Record<string, string | undefined> = process.env): Promise<number> {
  let config: Config;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(`eisora-selfhost: ${error.message}`);
    return 1;
  }

  // Everything past the configuration check can still fail for an ordinary reason: the store path is a file, the port
  // is taken, the directory is not writable. One line naming the cause and exit 1, never a stack trace.
  let store: DirectoryObjectStore;
  let oauth: OAuthAuthenticator | null = null;
  let server: RunningServer;
  try {
    store = await DirectoryObjectStore.open(config.storeDir);
    if (config.oauth !== null) {
      oauth = await createOAuthAuthenticator({ config, store: OAuthStore.open(config.oauth.stateDir) });
    }
    // The bearer-token mode passes none: the server builds its own check from the token, as it always has.
    const authenticator: Authenticator | undefined = oauth ?? undefined;
    server = listen({ config, store, authenticator });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    console.error(`eisora-selfhost: failed to start: ${cause}`);
    return 1;
  }
  const sweeper = startSweeper(store);
  const upkeep = oauth === null ? null : startMaintenance(() => oauth.maintain());

  console.log(
    [
      `eisora-selfhost listening on http://${server.hostname}:${server.port}${MCP_PATH}`,
      ...signInSummary(config, oauth),
      `zotero writes ${config.writeEnabled ? 'ON' : 'off'}`,
      `page rendering ${config.renderConfigured ? 'configured' : 'not configured'}`,
      `copies in ${config.storeDir}`,
    ].join(' | '),
  );

  await new Promise<void>((resolve) => {
    const shutdown = () => resolve();
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  sweeper.stop();
  upkeep?.stop();
  await server.stop();
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
