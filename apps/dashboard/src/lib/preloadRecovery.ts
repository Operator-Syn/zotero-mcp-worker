/**
 * Recovery from a stale lazy route chunk after a deploy (issue #328).
 *
 * The dashboard ships hashed route chunks. A document opened before a deploy keeps the old route graph, so its next
 * lazy import asks for a filename the new deployment no longer has and fails with `Failed to fetch dynamically
 * imported module`. Vite announces that failure on `vite:preloadError` before the router's error boundary sees it.
 *
 * The first failure reloads the document, which fetches the new index and current chunk hashes. A second failure
 * inside the window is left to the error boundary, so a genuinely broken asset cannot reload forever. The guard
 * lives in `window.name`, which survives a reload in the same tab without touching any storage API — the dashboard
 * keeps the Zotero key out of every storage surface, and its workspace test forbids storage calls outside the motion
 * switch. A tab whose `window.name` already belongs to something else is left alone; the boundary's own full reload
 * button still gives the reader a way out.
 */

export const PRELOAD_RELOAD_PREFIX = 'eisora:preload-reload:';
export const PRELOAD_RELOAD_WINDOW_MS = 30_000;

/** The tab-scoped string the guard reads and writes; `window.name` satisfies it. */
export interface TabName {
  get(): string;
  set(value: string): void;
}

/** A minimal event target, so tests can use a plain `EventTarget`. */
export interface PreloadEventTarget {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

/**
 * Claim the one reload this tab is allowed inside the window. Returns the new tab name when a reload is due, or
 * null when the guard is already hot or the tab name belongs to something else.
 */
export function claimPreloadReload(tabName: string, now: number): string | null {
  if (tabName !== '' && !tabName.startsWith(PRELOAD_RELOAD_PREFIX)) return null;
  const previous = tabName.startsWith(PRELOAD_RELOAD_PREFIX)
    ? Number(tabName.slice(PRELOAD_RELOAD_PREFIX.length))
    : Number.NaN;
  if (Number.isFinite(previous) && previous > 0 && now - previous < PRELOAD_RELOAD_WINDOW_MS) return null;
  return `${PRELOAD_RELOAD_PREFIX}${now}`;
}

/**
 * Listen for Vite's preload failure event, prevent the throw, and reload once. Returns the remover.
 */
export function installPreloadRecovery(
  target: PreloadEventTarget,
  tabName: TabName,
  reload: () => void,
  now: () => number = Date.now,
): () => void {
  const onPreloadError: EventListener = (event) => {
    const next = claimPreloadReload(tabName.get(), now());
    if (next === null) return;
    tabName.set(next);
    event.preventDefault();
    reload();
  };
  target.addEventListener('vite:preloadError', onPreloadError);
  return () => target.removeEventListener('vite:preloadError', onPreloadError);
}
