/**
 * The periodic retention sweep. The core deletes an expired copy it meets on a read and does not scan, so the host
 * owns the backstop (`packages/mcp-core/docs/host/01-host-interface.md`): a copy nobody reads again must still go at
 * `RETENTION_DAYS`. Runs once at start and then hourly; the age rule itself lives in the store and the core.
 */

import type { SweepResult } from './object-store';

export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface Sweepable {
  sweepExpired(now?: number): Promise<SweepResult>;
}

export function startSweeper(
  store: Sweepable,
  options: { intervalMs?: number; log?: (message: string) => void } = {},
): { stop(): void; first: Promise<void> } {
  const log = options.log ?? ((message: string) => console.log(message));
  let running = false;

  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const { scanned, removed } = await store.sweepExpired();
      if (removed > 0) log(`retention sweep removed ${removed} of ${scanned} stored copies`);
    } catch (error) {
      log(`retention sweep failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    } finally {
      running = false;
    }
  };

  const first = run();
  const timer = setInterval(() => void run(), options.intervalMs ?? SWEEP_INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer), first };
}
