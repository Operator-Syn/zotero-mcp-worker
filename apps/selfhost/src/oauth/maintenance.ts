/**
 * The periodic upkeep of the OAuth store: what has expired is dropped, and so is every registration nobody signed in
 * with. Like the retention sweep (`../sweep.ts`) it runs once at start and then on an interval, one run at a time, and
 * a failure is named in the log (never described: a message from deep inside may quote something it should not) and
 * does not stop the next run.
 */

export const MAINTENANCE_INTERVAL_MS = 5 * 60 * 1000;

export interface MaintenanceResult {
  /** Entries whose expiry had passed. */
  expired: number;
  /** Registered clients with no sign-in behind them, a day after they registered. */
  unusedClients: number;
}

export function startMaintenance(
  task: () => Promise<MaintenanceResult>,
  options: { intervalMs?: number; log?: (message: string) => void } = {},
): { stop(): void; first: Promise<void> } {
  const log = options.log ?? ((message: string) => console.log(message));
  let running = false;

  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const { expired, unusedClients } = await task();
      if (expired > 0 || unusedClients > 0) {
        log(`oauth upkeep removed ${expired} expired entries and ${unusedClients} unused registrations`);
      }
    } catch (error) {
      log(`oauth upkeep failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    } finally {
      running = false;
    }
  };

  const first = run();
  const timer = setInterval(() => void run(), options.intervalMs ?? MAINTENANCE_INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer), first };
}
