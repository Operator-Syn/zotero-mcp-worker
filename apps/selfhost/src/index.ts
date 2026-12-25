/**
 * Entry point: `bun src/index.ts`, or `bun run --cwd apps/selfhost start` from the repository root.
 *
 * Reads the environment (Bun also loads a `.env` beside the working directory), refuses to start on any problem
 * `loadConfig` finds, opens the object store, starts the retention sweep and listens. Nothing here is printed that
 * could be a secret: the startup line names the address, the write switch, the renderer's presence and the store path.
 */

import { type Config, ConfigError, loadConfig } from './config';
import { DirectoryObjectStore } from './object-store';
import { listen, MCP_PATH, type RunningServer } from './server';
import { startSweeper } from './sweep';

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
  let server: RunningServer;
  try {
    store = await DirectoryObjectStore.open(config.storeDir);
    server = listen({ config, store });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    console.error(`eisora-selfhost: failed to start: ${cause}`);
    return 1;
  }
  const sweeper = startSweeper(store);

  console.log(
    [
      `eisora-selfhost listening on http://${server.hostname}:${server.port}${MCP_PATH}`,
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
  await server.stop();
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
