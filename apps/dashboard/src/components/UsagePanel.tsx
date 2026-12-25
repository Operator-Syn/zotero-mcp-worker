import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { allowanceWarning, BOOST_ENDED_VISIBLE_MS } from '~/lib/allowance';
import type { ConnectApi, Usage } from '~/lib/api';
import { useRefetchOnFocus } from '~/lib/useRefetchOnFocus';
import { BoostThanks } from './BoostThanks';
import { Drawer } from './Drawer';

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
  useRefetchOnFocus(query.refetch);
  const now = useNow();
  const boosted = query.data !== undefined && query.data.boostUntil !== null && query.data.boostUntil > now;
  const summary = query.isError
    ? 'Could not read it'
    : query.data === undefined
      ? 'Reading…'
      : `${percentUsed(query.data)}% used, ${resetLine(query.data.resetAt, now).toLowerCase()}`;

  return (
    <Drawer
      id="usage"
      title="today’s allowance"
      summary={summary}
      label="allowance"
      tag={query.data === undefined ? '…' : `${percentUsed(query.data)}%`}
      folders={query.data === undefined ? 0 : Math.round((percentUsed(query.data) / 100) * 6)}
      badge={boosted ? '2×' : undefined}
      boosted={boosted}
      defaultOpen
    >
      <section aria-labelledby="usage-title">
        {query.isError ? (
          <p role="alert" className="text-[1.05rem] text-red-pen">
            {query.error.message}
          </p>
        ) : query.data === undefined ? (
          <p role="status" className="text-ink-soft">
            Reading your usage&hellip;
          </p>
        ) : (
          <Figures usage={query.data} now={now} />
        )}
      </section>
    </Drawer>
  );
}

/** The share of today's allowance used, rounded and held to 0..100. */
function percentUsed(usage: Usage): number {
  return usage.limit > 0 ? Math.min(100, Math.max(0, Math.round((usage.used / usage.limit) * 100))) : 100;
}

interface FiguresProps {
  readonly usage: Usage;
  readonly now: number;
}

/** What the person can act on: the share used, the two kinds of spend apart, and how many scanned pages are left. */
function Figures({ usage, now }: FiguresProps) {
  const percent = percentUsed(usage);
  const boosted = usage.boostUntil !== null && usage.boostUntil > now;
  const boost = boostLine(usage.boostUntil, now);
  const warning = allowanceWarning(usage);
  return (
    <>
      {/* The note decides for itself whether there is anything to thank: it returns nothing once a boost has ended. */}
      <BoostThanks usage={usage} now={now} />
      {/* One row: the share used on the left, when it resets on the right (it wraps under on a phone). */}
      <p className="flex flex-wrap items-baseline justify-between gap-x-4 text-[1.05rem] text-ink">
        <span>
          <span className="font-bold">{percent}%</span> of today&rsquo;s allowance used
        </span>{' '}
        <span className="text-[0.95rem] text-ink-soft">{resetLine(usage.resetAt, now)}</span>
      </p>
      <progress
        className="meter mt-2"
        aria-label="Share of today's allowance used"
        max={usage.limit}
        value={Math.min(usage.used, usage.limit)}
      />
      {/* It appears on its own while the tab is open, because the meter polls: `role="status"` is what makes
          the crossing news to a screen reader instead of a silent change to a paragraph. */}
      {warning === null ? null : (
        <p role="status" className="mt-2 text-[0.95rem] text-ink-soft">
          {warning}
        </p>
      )}
      {/* What was spent and what is left, side by side: two facts about the same pool. */}
      <p className="mt-2 flex flex-wrap gap-x-5 text-[1.05rem] text-ink">
        <span>
          {plural(usage.readCalls, 'request')}, {plural(usage.pages, 'scanned page')}
        </span>{' '}
        <span>
          {usage.pagesRemaining > 0
            ? `About ${usage.pagesRemaining.toLocaleString()} scanned ${usage.pagesRemaining === 1 ? 'page' : 'pages'} left today.`
            : 'No scanned pages left today.'}
        </span>
      </p>
      <p className="mt-2 text-balance text-[0.95rem] text-ink-soft">
        One request is one question to your assistant. A scanned page counts as 20 requests.
      </p>
      {boosted || boost === null ? null : <p className="mt-2 text-[0.95rem] text-ink">{boost}</p>}
      <p className="text-[0.95rem]">
        <a
          href="/connect/payments"
          className="inline-flex min-h-11 items-center underline decoration-blue-pen decoration-2 underline-offset-4"
        >
          Your payments
        </a>
      </p>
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

const DAY_MS = 86_400_000;

/**
 * The calendar date of an instant, `YYYY-MM-DD`, in the visitor's own zone.
 *
 * Built from local parts rather than `toLocaleDateString`, so the day a boost ends is the day the visitor's own
 * calendar shows and the sentence cannot change shape with the machine's locale. `clockTime` still owns times.
 */
function calendarDate(instant: number): string {
  const date = new Date(instant);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Whether two instants fall on the same day of the visitor's calendar. */
function sameDay(a: number, b: number): boolean {
  return calendarDate(a) === calendarDate(b);
}

/**
 * Whole days between two instants' local midnights.
 *
 * Counted on the calendar rather than as elapsed time divided by 24 hours: a boost that crosses a daylight-saving
 * change is seven calendar days apart but 167 or 169 hours, and dividing would print eight or six while the date
 * beside it said otherwise. The round absorbs the hour.
 */
function calendarDays(from: number, to: number): number {
  const start = new Date(from);
  start.setHours(0, 0, 0, 0);
  const end = new Date(to);
  end.setHours(0, 0, 0, 0);
  return Math.round((end.getTime() - start.getTime()) / DAY_MS);
}

/**
 * What to say about a donation boost, from the clock the panel already runs.
 *
 * Null is a tenant that was never boosted, which is why it says nothing; a boost in the past is a different fact
 * and says when it ended, because the limits silently dropped back and the person should be able to see that it
 * was not their mistake. Recomputed every second from `now`, so the sentence turns from "ends today" to "ended"
 * while the tab is open, without asking the server again.
 */
export function boostLine(boostUntil: number | null, now: number): string | null {
  if (boostUntil === null) return null;
  if (boostUntil > now) {
    if (sameDay(boostUntil, now)) return 'Donor boost ends today.';
    const days = calendarDays(now, boostUntil);
    return `Donor boost until ${calendarDate(boostUntil)} — ${plural(days, 'day')} left.`;
  }
  // Ended, and still inside the week in which the drop is news rather than history (issue #128). Past it the line
  // goes rather than ageing into a permanent footnote about a donation from months ago.
  if (now - boostUntil <= BOOST_ENDED_VISIBLE_MS) {
    return `Boost ended on ${calendarDate(boostUntil)}. Limits are back to the base rate.`;
  }
  return null;
}
