import { useEffect, useRef } from 'react';

/**
 * Asks a query again when the window regains focus (issue #186).
 *
 * TanStack Query listens for `visibilitychange`, which does not fire when another application's window comes in front of
 * a tab that stayed visible, so the page also listens for the window's own `focus`. Pass the query's `refetch`. It is
 * asked without cancelling a fetch already in flight, and the query's own rules (interval, staleness) still apply.
 */
export function useRefetchOnFocus(refetch: (options: { cancelRefetch: boolean }) => unknown): void {
  const latest = useRef(refetch);
  useEffect(() => {
    latest.current = refetch;
  });
  useEffect(() => {
    const onFocus = () => void latest.current({ cancelRefetch: false });
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
}
