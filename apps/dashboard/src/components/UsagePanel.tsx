import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { ConnectApi, Usage } from '~/lib/api';

/** How often the meter is asked for again. The counter only moves when the person's own assistant calls arrive. */
const POLL_MS = 5000;

/**
 * "6h 12m", "42m", "40s". Hours and minutes while there is at least a minute left, seconds under it, and null once
 * the instant has passed, which the caller says differently.
 */
export function countdown(remainingMs: number): string | null {
  if (remainingMs <= 0) return null;
  const seconds = Math.ceil(remainingMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes}m` : `${hours}h ${minutes % 60}m`;
}

/** The wall-clock time of the reset, in the visitor's own locale and zone. */
function clockTime(instant: number): string {
  return new Date(instant).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** The current time, advanced locally once a second. The interval is cleared when the component goes. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

interface UsagePanelProps {
  readonly api: ConnectApi;
}

/**
 * The daily meter: what the signed-in person has spent today, of what, and when it resets.
 *
 * It polls `GET /connect/usage` every five seconds and again when the window regains focus, because the counter
 * moves when this person's own assistant calls arrive at the MCP Worker, which this page cannot hear. The countdown
 * is local arithmetic on `resetAt` and costs no request. The QueryClient is made per instance and provided here,
 * not held in a module, so a server render never shares one between visitors.
 */
export function UsagePanel({ api }: UsagePanelProps) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <Meter api={api} />
    </QueryClientProvider>
  );
}

function Meter({ api }: UsagePanelProps) {
  const query = useQuery({
    queryKey: ['usage'],
    queryFn: () => api.getUsage(),
    refetchInterval: POLL_MS,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const now = useNow();

  return (
    <section aria-labelledby="usage-title" className="mt-8">
      <h2 id="usage-title" className="font-pen text-[2rem] leading-none text-blue-pen">
        today&rsquo;s allowance
      </h2>

      {query.isError ? (
        <p role="alert" className="mt-4 text-[1.05rem] text-red-pen">
          {query.error.message}
        </p>
      ) : query.data === undefined ? (
        <p role="status" className="mt-4 text-ink-soft">
          Reading your usage&hellip;
        </p>
      ) : (
        <Figures usage={query.data} now={now} updatedAt={query.dataUpdatedAt} />
      )}
    </section>
  );
}

interface FiguresProps {
  readonly usage: Usage;
  readonly now: number;
  readonly updatedAt: number;
}

/** What the person can act on: the share used, the two kinds of spend apart, and how many scanned pages are left. */
function Figures({ usage, now, updatedAt }: FiguresProps) {
  const percent = usage.limit > 0 ? Math.min(100, Math.max(0, Math.round((usage.used / usage.limit) * 100))) : 100;
  const boosted = usage.boostUntil !== null && usage.boostUntil > now;
  return (
    <>
      <p className="mt-4 text-[1.05rem] text-ink">
        <span className="font-bold">{percent}%</span> of today&rsquo;s allowance used
      </p>
      <progress
        className="meter mt-2"
        aria-label="Share of today's allowance used"
        max={usage.limit}
        value={Math.min(usage.used, usage.limit)}
      />
      <p className="mt-2 text-[1.05rem] text-ink">
        {plural(usage.readCalls, 'request')} &middot; {plural(usage.pages, 'scanned page')}
      </p>
      <p className="mt-2 text-[1.05rem] text-ink">
        {usage.pagesRemaining > 0
          ? `About ${usage.pagesRemaining.toLocaleString()} scanned ${usage.pagesRemaining === 1 ? 'page' : 'pages'} left today.`
          : 'No scanned pages left today.'}
      </p>
      <p className="mt-2 text-[0.95rem] text-ink-soft">
        {resetLine(usage.resetAt, now)} &mdash; {updatedLine(updatedAt, now)}
      </p>
      <p className="mt-3 max-w-xl text-[0.95rem] text-ink-soft">
        One request is one question to your assistant. Looking at a scanned page counts as 20 requests.
      </p>
      {boosted ? (
        <p className="mt-2 text-[0.95rem] text-ink">Your donation has doubled today&rsquo;s allowance.</p>
      ) : null}
    </>
  );
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;
}

function resetLine(resetAt: string, now: number): string {
  const reset = Date.parse(resetAt);
  const left = countdown(reset - now);
  return left === null ? `Resets at ${clockTime(reset)}` : `Resets in ${left}`;
}

/** "updated 4s ago": how old the figures on screen are, ticking with the same clock as the countdown. */
function updatedLine(updatedAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (seconds < 60) return `updated ${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `updated ${minutes}m ago` : `updated ${Math.floor(minutes / 60)}h ago`;
}
