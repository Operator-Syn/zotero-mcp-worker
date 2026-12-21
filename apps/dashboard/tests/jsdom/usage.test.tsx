import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoostThanks } from '~/components/BoostThanks';
import { ConnectPage } from '~/components/ConnectPage';
import { boostLine, countdown, UsagePanel } from '~/components/UsagePanel';
import { ALLOWANCE_WARNINGS, BOOST_MULTIPLIER, everydayLimit } from '~/lib/allowance';
import { createConnectApi } from '~/lib/api';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * The usage meter against a stubbed `GET /connect/usage`, on fake timers: the numbers the server sent, the five-second
 * poll, the local countdown, the server's own words on a refusal, and no inline `style` attribute (the CSP forbids it).
 */

const MCP = PRODUCTION_ORIGINS.mcp;
const NOW = new Date('2026-12-20T17:48:00.000Z');
const RESET = '2026-12-21T00:00:00.000Z';

function usageBody(overrides: Record<string, unknown> = {}) {
  return {
    limit: 20000,
    used: 3140,
    readCalls: 3000,
    pages: 7,
    remaining: 16860,
    pagesRemaining: 843,
    resetAt: RESET,
    boostUntil: null,
    ...overrides,
  };
}

function stubUsage(handler: () => Response | Promise<Response>) {
  const calls: string[] = [];
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    calls.push(new URL(String(input)).pathname);
    return handler();
  });
  const api = createConnectApi(MCP, stub as unknown as typeof fetch);
  return { api, stub, calls };
}

/** Lets the pending fetch and the render that follows it settle without moving the clock. */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('countdown', () => {
  it('reads hours and minutes, then minutes, then seconds, and nothing once the instant has passed', () => {
    expect(countdown(6 * 3_600_000 + 12 * 60_000)).toBe('6h 12m');
    expect(countdown(42 * 60_000)).toBe('42m');
    expect(countdown(40_000)).toBe('40s');
    expect(countdown(0)).toBeNull();
    expect(countdown(-5)).toBeNull();
  });
});

describe('the usage panel', () => {
  it('shows the numbers the server sent, a native progress bar and the countdown', async () => {
    const { api, calls } = stubUsage(() => Response.json(usageBody()));
    render(<UsagePanel api={api} />);
    expect(screen.getByText(/Reading your usage/)).toBeTruthy();
    await settle();

    expect(calls).toEqual(['/connect/usage']);
    expect(screen.getByText('16%').parentElement?.textContent).toBe('16% of today’s allowance used');
    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('max')).toBe('20000');
    expect(bar.getAttribute('value')).toBe('3140');
    expect(screen.getByText(/^Resets in 6h 12m/)).toBeTruthy();
  });

  it('asks again after five seconds, and not before', async () => {
    const { api, calls } = stubUsage(() => Response.json(usageBody()));
    render(<UsagePanel api={api} />);
    await settle();
    expect(calls).toHaveLength(1);

    await advance(4_000);
    expect(calls).toHaveLength(1);
    await advance(1_000);
    expect(calls).toHaveLength(2);
    await advance(5_000);
    expect(calls).toHaveLength(3);
  });

  it('shows a newer number when the next answer differs', async () => {
    const answers = [usageBody({ readCalls: 100, pages: 0 }), usageBody({ readCalls: 140, pages: 0 })];
    const { api } = stubUsage(() => Response.json(answers.shift() ?? usageBody({ readCalls: 140, pages: 0 })));
    render(<UsagePanel api={api} />);
    await settle();
    expect(screen.getByText(/^100 requests/)).toBeTruthy();
    await advance(5_000);
    expect(screen.getByText(/^140 requests/)).toBeTruthy();
  });

  it('counts down locally every second without another request', async () => {
    const { api, calls } = stubUsage(() =>
      Response.json(usageBody({ resetAt: new Date(NOW.getTime() + 3 * 60_000).toISOString() })),
    );
    render(<UsagePanel api={api} />);
    await settle();
    expect(screen.getByText(/^Resets in 3m/)).toBeTruthy();

    await advance(1_000);
    expect(screen.getByText(/^Resets in 2m/)).toBeTruthy();
    expect(calls).toHaveLength(1);
  });

  it('reads seconds under a minute, and the clock time once the instant has passed', async () => {
    const resetAt = new Date(NOW.getTime() + 40_000).toISOString();
    const { api } = stubUsage(() => Response.json(usageBody({ resetAt })));
    render(<UsagePanel api={api} />);
    await settle();
    expect(screen.getByText(/^Resets in 40s/)).toBeTruthy();

    await advance(2_000);
    expect(screen.getByText(/^Resets in 38s/)).toBeTruthy();
    // Past the reset, with the poll still returning the old instant: say when it was, not a negative countdown.
    await advance(45_000);
    expect(screen.getByText(/^Resets at /)).toBeTruthy();
  });

  it('clears its interval and stops polling when it is removed', async () => {
    const { api, calls } = stubUsage(() => Response.json(usageBody()));
    const { unmount } = render(<UsagePanel api={api} />);
    await settle();
    const before = calls.length;
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    unmount();
    expect(cleared).toHaveBeenCalled();
    await advance(30_000);
    expect(calls).toHaveLength(before);
  });

  it('shows the server’s own words verbatim on a refusal, and no numbers', async () => {
    const { api } = stubUsage(() => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    render(<UsagePanel api={api} />);
    await settle();

    expect(screen.getByRole('alert').textContent).toBe('Sign in to continue.');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(/allowance used/)).toBeNull();
  });

  it('says the request did not complete when there was no answer, instead of guessing a zero', async () => {
    const stub = vi.fn(async () => {
      throw new TypeError('network down');
    });
    render(<UsagePanel api={createConnectApi(MCP, stub as unknown as typeof fetch)} />);
    await settle();

    expect(screen.getByRole('alert').textContent).toMatch(/did not complete/);
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('rejects an answer that is not the promised shape', async () => {
    const { api } = stubUsage(() => Response.json({ limit: 'lots' }));
    render(<UsagePanel api={api} />);
    await settle();
    expect(screen.getByRole('alert').textContent).toMatch(/not in a shape/);
  });

  it('carries no inline style attribute anywhere in its output', async () => {
    const { api } = stubUsage(() => Response.json(usageBody({ used: 19000, remaining: 1000, pagesRemaining: 50 })));
    const { container } = render(<UsagePanel api={api} />);
    await settle();
    expect(container.querySelector('[style]')).toBeNull();
    expect(container.innerHTML).not.toMatch(/\sstyle=/);
  });

  it('sends the cookie, asks for JSON and puts nothing in the query string', async () => {
    const stub = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(usageBody()));
    render(<UsagePanel api={createConnectApi(MCP, stub as unknown as typeof fetch)} />);
    await settle();
    const [url, init] = stub.mock.calls[0] ?? [];
    expect(new URL(String(url)).search).toBe('');
    expect(init?.credentials).toBe('include');
    expect((init?.headers as Record<string, string> | undefined)?.Accept).toBe('application/json');
  });

  it('lays the meter out in three rows: used and reset together, spent and left together, one line of explanation, then the way to the statement', async () => {
    const { api } = stubUsage(() => Response.json(usageBody({ readCalls: 26, pages: 1, pagesRemaining: 498 })));
    const { container } = render(<UsagePanel api={api} />);
    await settle();
    const section = container.querySelector('section');
    const rows = [...(section?.querySelectorAll('p') ?? [])].map((p) => p.textContent?.replace(/\s+/g, ' '));
    expect(rows).toEqual([
      expect.stringMatching(/^16% of today’s allowance used Resets in 6h 12m$/),
      '26 requests, 1 scanned page About 498 scanned pages left today.',
      'One request is one question to your assistant. A scanned page counts as 20 requests.',
      // The statement's door (issue #169): a link, not a figure, so the three rows above stay the whole of the meter.
      'Your payments',
    ]);
    // Compact is not hidden: every figure is on the page, none behind a hidden attribute or a collapsed element.
    expect(section?.querySelector('[hidden], [aria-hidden="true"]')).toBeNull();
    // The reset sits beside the share used, in the same row, and the bar is not between them.
    const first = section?.querySelector('p');
    expect(first?.textContent).toMatch(/Resets in/);
    expect(first?.nextElementSibling?.tagName).toBe('PROGRESS');
  });

  it('states the render weight the Worker actually charges', async () => {
    // A path from the module's own location, as a string: the jsdom `URL` class is not the one `fileURLToPath` wants.
    const source = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../../../packages/core/src/tenants.ts'),
      'utf8',
    );
    const weight = /export const USAGE_RENDER_WEIGHT = (\d+);/.exec(source)?.[1];
    const { api } = stubUsage(() => Response.json(usageBody()));
    render(<UsagePanel api={api} />);
    await settle();
    expect(
      screen.getByText(`One request is one question to your assistant. A scanned page counts as ${weight} requests.`),
    ).toBeTruthy();
  });

  it('no longer carries the apology for the units', async () => {
    const { api } = stubUsage(() => Response.json(usageBody()));
    const { container } = render(<UsagePanel api={api} />);
    await settle();
    expect(container.textContent).not.toContain(
      'Every call counts as 1, and a page render counts as 20, so the figures above are in those units rather than in pages.',
    );
    expect(container.textContent).not.toMatch(/in those units|rather than in pages|read-equivalent/);
  });

  it('says the share of the allowance used, rounded and clamped to 0..100', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ used: 0, readCalls: 0, pages: 0 }, '0%'],
      [{ used: 26, limit: 10000 }, '0%'],
      [{ used: 5000, limit: 10000 }, '50%'],
      [{ used: 9999, limit: 10000 }, '100%'],
      [{ used: 12000, limit: 10000 }, '100%'],
    ];
    for (const [overrides, expected] of cases) {
      const { api } = stubUsage(() => Response.json(usageBody(overrides)));
      const { unmount } = render(<UsagePanel api={api} />);
      await settle();
      expect(screen.getByText(expected).parentElement?.textContent).toBe(`${expected} of today’s allowance used`);
      unmount();
    }
  });

  it('counts requests and scanned pages apart, singular at one', async () => {
    const answers = [
      usageBody({ readCalls: 26, pages: 0 }),
      usageBody({ readCalls: 1, pages: 1 }),
      usageBody({ readCalls: 1234, pages: 2 }),
    ];
    for (const body of answers) {
      const { api } = stubUsage(() => Response.json(body));
      const { unmount } = render(<UsagePanel api={api} />);
      await settle();
      const line = `${body.readCalls.toLocaleString()} request${body.readCalls === 1 ? '' : 's'}, ${body.pages} scanned page${body.pages === 1 ? '' : 's'}`;
      expect(line).not.toMatch(/\u00b7/);
      expect(screen.getByText(line)).toBeTruthy();
      unmount();
    }
  });

  it('says how many scanned pages are left, and says none left under one page', async () => {
    const { api } = stubUsage(() => Response.json(usageBody({ pagesRemaining: 498 })));
    const first = render(<UsagePanel api={api} />);
    await settle();
    expect(screen.getByText('About 498 scanned pages left today.')).toBeTruthy();
    first.unmount();

    const one = stubUsage(() => Response.json(usageBody({ pagesRemaining: 1 })));
    const second = render(<UsagePanel api={one.api} />);
    await settle();
    expect(screen.getByText('About 1 scanned page left today.')).toBeTruthy();
    second.unmount();

    // A remainder smaller than one page (a page costs 20) arrives as pagesRemaining 0.
    const none = stubUsage(() => Response.json(usageBody({ remaining: 19, pagesRemaining: 0 })));
    render(<UsagePanel api={none.api} />);
    await settle();
    expect(screen.getByText('No scanned pages left today.')).toBeTruthy();
    expect(screen.queryByText(/About/)).toBeNull();
  });

  it('says something about the boost only while it is live, and says when it ended after that', async () => {
    const live = stubUsage(() => Response.json(usageBody({ boostUntil: NOW.getTime() + 6 * 86_400_000 })));
    const first = render(<UsagePanel api={live.api} />);
    await settle();
    expect(screen.getByText(/^Donor boost until \d{4}-\d{2}-\d{2} — 6 days left\.$/)).toBeTruthy();
    first.unmount();

    const past = stubUsage(() => Response.json(usageBody({ boostUntil: NOW.getTime() - 86_400_000 })));
    const second = render(<UsagePanel api={past.api} />);
    await settle();
    expect(screen.getByText(/^Boost ended on \d{4}-\d{2}-\d{2}\. Limits are back to the base rate\.$/)).toBeTruthy();
    second.unmount();

    const never = stubUsage(() => Response.json(usageBody({ boostUntil: null })));
    render(<UsagePanel api={never.api} />);
    await settle();
    expect(screen.queryByText(/boost/i)).toBeNull();
  });

  it('thanks a donor with a note that says what changed, in that person’s own numbers, while the boost is live', async () => {
    const { api } = stubUsage(() =>
      Response.json(
        usageBody({
          boostUntil: NOW.getTime() + 6 * 86_400_000,
          limit: 20000,
          used: 7600,
          remaining: 12400,
          pagesRemaining: 620,
        }),
      ),
    );
    render(<UsagePanel api={api} />);
    await settle();

    const note = screen.getByRole('complementary', { name: /thank you/i });
    expect(within(note).getByRole('heading', { name: 'Thank you.' })).toBeTruthy();
    // The whole sentence, because the point of it is that it says a number: what a day allows now, what it goes back to,
    // and that what is left is one pool. "The everyday allowance is back when it ends" said none of that.
    const body = note.querySelector('.thanks-body')?.textContent?.replace(/\s+/g, ' ');
    expect(body).toBe(
      'Your donation doubled your daily allowance: 20,000 requests a day instead of 10,000, until the date below. ' +
        'Left today: 12,400 requests, or 620 scanned pages, or a mix.',
    );
    // One pool, never two budgets: nothing in the note may join the two figures with "and".
    expect(body).not.toMatch(/requests and/);
    // The end date is #110's sentence, shown inside the note rather than as a second copy of the arithmetic.
    expect(within(note).getByText(/^Donor boost until \d{4}-\d{2}-\d{2} — 6 days left\.$/)).toBeTruthy();
  });

  it('draws the stamp as decoration: flat, hidden from a screen reader, and carrying no meaning the sentence lacks', async () => {
    const { api } = stubUsage(() =>
      Response.json(usageBody({ boostUntil: NOW.getTime() + 6 * 86_400_000, limit: 20000 })),
    );
    render(<UsagePanel api={api} />);
    await settle();
    const note = screen.getByRole('complementary', { name: /thank you/i });
    const stamp = note.querySelector('.thanks-stamp');
    expect(stamp?.getAttribute('aria-hidden')).toBe('true');
    // It says what it is for: the multiplier large, with its two words.
    expect(stamp?.textContent?.replace(/\s+/g, '')).toBe('donor2×boost');
    // The earlier wax disc, with its ribbon, is gone: a stamp is an impression, and the 3D seal belongs to the cabinet.
    expect(note.querySelector('.thanks-seal')).toBeNull();
  });

  it('works out the everyday limit from the boosted one, and mirrors the multiplier the Worker uses', () => {
    expect(everydayLimit(20000)).toBe(10000);
    expect(everydayLimit(20001)).toBe(10000);
    expect(everydayLimit(2)).toBe(1);
    const source = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../../../packages/core/src/tenants.ts'),
      'utf8',
    );
    const multiplier = /export const BOOST_MULTIPLIER = (\d+);/.exec(source)?.[1];
    expect(multiplier).toBeDefined();
    expect(BOOST_MULTIPLIER).toBe(Number(multiplier));
  });

  it('says one thing in one place: the note while live, the plain sentence once it has ended', async () => {
    const live = stubUsage(() =>
      Response.json(usageBody({ boostUntil: NOW.getTime() + 6 * 86_400_000, remaining: 12400, pagesRemaining: 620 })),
    );
    const first = render(<UsagePanel api={live.api} />);
    await settle();
    expect(screen.getByRole('complementary', { name: /thank you/i })).toBeTruthy();
    // The note carries the date, so the panel below must not repeat it.
    expect(screen.getAllByText(/^Donor boost until /)).toHaveLength(1);
    first.unmount();

    const past = stubUsage(() => Response.json(usageBody({ boostUntil: NOW.getTime() - 86_400_000 })));
    render(<UsagePanel api={past.api} />);
    await settle();
    // A thank-you for something that has finished is not a thank-you.
    expect(screen.queryByRole('complementary', { name: /thank you/i })).toBeNull();
    expect(screen.getByText(/^Boost ended on \d{4}-\d{2}-\d{2}\. Limits are back to the base rate\.$/)).toBeTruthy();
  });

  it('marks the shut drawer with a chip while the boost is live, and says in words what the chip means', async () => {
    const live = stubUsage(() => Response.json(usageBody({ boostUntil: NOW.getTime() + 6 * 86_400_000 })));
    const first = render(<UsagePanel api={live.api} />);
    await settle();
    const tab = document.querySelector('#drawer-usage > summary') as HTMLElement;
    const badge = tab.querySelector('.drawer-badge');
    expect(badge?.textContent).toContain('2×');
    expect(badge?.textContent).toContain(', doubled by a donation');
    // The glyph itself is hidden from a screen reader; the words carry the meaning.
    expect(badge?.querySelector('[aria-hidden="true"]')?.textContent).toBe('2×');
    first.unmount();

    const never = stubUsage(() => Response.json(usageBody({ boostUntil: null })));
    render(<UsagePanel api={never.api} />);
    await settle();
    expect(document.querySelector('.drawer-badge')).toBeNull();
  });

  it('marks the drawer for the cabinet only while the boost is live, which is how the wax seal gets there', async () => {
    const live = stubUsage(() => Response.json(usageBody({ boostUntil: NOW.getTime() + 6 * 86_400_000 })));
    const first = render(<UsagePanel api={live.api} />);
    await settle();
    expect((document.getElementById('drawer-usage') as HTMLElement).dataset.boost).toBe('true');
    first.unmount();

    const ended = stubUsage(() => Response.json(usageBody({ boostUntil: NOW.getTime() - 1 })));
    render(<UsagePanel api={ended.api} />);
    await settle();
    expect((document.getElementById('drawer-usage') as HTMLElement).dataset.boost).toBeUndefined();
  });

  it('counts one request and one page in the singular, because a note that says "1 requests" is not a thank-you', async () => {
    const { api } = stubUsage(() =>
      Response.json(
        usageBody({ boostUntil: NOW.getTime() + 6 * 86_400_000, limit: 20000, remaining: 1, pagesRemaining: 1 }),
      ),
    );
    render(<UsagePanel api={api} />);
    await settle();
    const note = screen.getByRole('complementary', { name: /thank you/i });
    const body = note.querySelector('.thanks-body')?.textContent?.replace(/\s+/g, ' ');
    expect(body).toMatch(/Left today: 1 request, or 1 scanned page, or a mix\.$/);
    expect(body).not.toMatch(/1 (requests|scanned pages)/);
  });

  it('says plainly that nothing is left when the pool is spent, instead of listing zeros', async () => {
    const { api } = stubUsage(() =>
      Response.json(
        usageBody({
          boostUntil: NOW.getTime() + 6 * 86_400_000,
          limit: 20000,
          used: 20000,
          remaining: 0,
          pagesRemaining: 0,
        }),
      ),
    );
    render(<UsagePanel api={api} />);
    await settle();
    const note = screen.getByRole('complementary', { name: /thank you/i });
    const body = note.querySelector('.thanks-body')?.textContent?.replace(/\s+/g, ' ');
    expect(body).toBe(
      "Your donation doubled your daily allowance: 20,000 requests a day instead of 10,000, until the date below. Nothing is left of today's.",
    );
    expect(body).not.toMatch(/Left today/);
  });

  it('thanks nobody for a boost that has ended or never was, even when handed one', async () => {
    // The note is the thing that says "thank you", so it is the thing that refuses: a caller that gets the clock wrong
    // must not be able to make the page thank someone for an allowance they no longer have.
    const base = usageBody({
      limit: 20000,
      used: 3140,
      readCalls: 3000,
      pages: 7,
      remaining: 16860,
      pagesRemaining: 843,
      resetAt: RESET,
    });
    const ended = render(<BoostThanks usage={{ ...base, boostUntil: NOW.getTime() - 1 }} now={NOW.getTime()} />);
    expect(ended.container.textContent).toBe('');
    ended.unmount();
    const never = render(<BoostThanks usage={{ ...base, boostUntil: null }} now={NOW.getTime()} />);
    expect(never.container.textContent).toBe('');
    never.unmount();
    // ...and at exactly the instant it ends, it is over.
    const edge = render(<BoostThanks usage={{ ...base, boostUntil: NOW.getTime() }} now={NOW.getTime()} />);
    expect(edge.container.textContent).toBe('');
    edge.unmount();
    const live = render(<BoostThanks usage={{ ...base, boostUntil: NOW.getTime() + 1 }} now={NOW.getTime()} />);
    expect(live.getByRole('heading', { name: 'Thank you.' })).toBeTruthy();
  });

  it('counts down to the reset and says nothing about how old the figures are', async () => {
    const { api } = stubUsage(() => Response.json(usageBody()));
    render(<UsagePanel api={api} />);
    await settle();
    expect(screen.getByText(/^Resets in 6h 12m$/)).toBeTruthy();
    await advance(4_000);
    expect(screen.getByText(/^Resets in 6h 11m$/)).toBeTruthy();
    expect(screen.queryByText(/updated .*ago/)).toBeNull();
  });
});

describe('where the panel appears', () => {
  const CONNECTED = {
    connected: true,
    zoteroUserId: '12345',
    permissions: { user: { library: true, write: false, files: true, notes: true }, groups: {} },
    libraries: [],
  };

  function page(state: () => Response) {
    const stub = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === '/connect/state') return state();
      if (path === '/connect/usage') return Response.json(usageBody());
      throw new Error(`unexpected call: ${path}`);
    });
    return {
      stub,
      view: (
        <ConnectPage
          api={createConnectApi(MCP, stub as unknown as typeof fetch)}
          signInHref={signInUrl(PRODUCTION_ORIGINS)}
          mcpAddress={mcpEndpoint(PRODUCTION_ORIGINS)}
        />
      ),
    };
  }

  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });

  it('is in the connected state, and polls from there', async () => {
    const { view, stub } = page(() => Response.json(CONNECTED));
    render(view);
    await settle();
    await settle();
    await settle();
    expect(screen.getByText('16%')).toBeTruthy();
    expect(stub.mock.calls.filter(([input]) => new URL(String(input)).pathname === '/connect/usage')).toHaveLength(1);
  });

  it('is not in the signed-out state, and nothing asks for usage there', async () => {
    const { view, stub } = page(() => Response.json({ error: 'Sign in to continue.' }, { status: 401 }));
    render(view);
    await settle();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(stub.mock.calls.some(([input]) => new URL(String(input)).pathname === '/connect/usage')).toBe(false);
  });
});

describe('boostLine', () => {
  const T = new Date(2026, 11, 20, 12, 0, 0, 0).getTime();

  it('says it has ended at the exact instant it ends, not a second later', () => {
    expect(boostLine(T, T)).toBe('Boost ended on 2026-12-20. Limits are back to the base rate.');
    expect(boostLine(T, T - 1)).toBe('Donor boost ends today.');
  });

  it('counts calendar days, so the number matches the date beside it', () => {
    expect(boostLine(T + 5.2 * 86_400_000, T)).toBe('Donor boost until 2026-12-25 — 5 days left.');
    expect(boostLine(T + 1 * 86_400_000, T)).toBe('Donor boost until 2026-12-21 — 1 day left.');
    // Seven days apart, though a daylight-saving change makes it 167 or 169 hours: the date rules, not the hours.
    expect(boostLine(T + 7 * 86_400_000 + 3_600_000, T)).toBe('Donor boost until 2026-12-27 — 7 days left.');
  });

  it('says nothing for a tenant that was never boosted', () => {
    expect(boostLine(null, T)).toBeNull();
  });

  it('keeps the ended line for a week after the end, inclusive, and then stops saying it', () => {
    const ended = new Date(2026, 11, 20, 12, 0, 0, 0).getTime();
    const day = 86_400_000;
    // Inside the week: the limits halved and the person should be able to see it was not their mistake.
    expect(boostLine(ended, ended + 1)).toContain('Boost ended on');
    expect(boostLine(ended, ended + 6 * day)).toContain('Boost ended on');
    // Exactly seven days is still the week; a millisecond past it is history and says nothing.
    expect(boostLine(ended, ended + 7 * day)).toBe('Boost ended on 2026-12-20. Limits are back to the base rate.');
    expect(boostLine(ended, ended + 7 * day + 1)).toBeNull();
  });

  it('brings every live line back when the same tenant donates again', () => {
    // Ageing out is display-only: the panel derives everything from `boostUntil`, so a new donation (which
    // `recordBoost` sets to MAX(existing, now) + thirty days) restores the line, the note and the chip with no
    // stored marker of its own.
    const before = new Date(2026, 11, 1, 12, 0, 0, 0).getTime();
    const now = new Date(2026, 11, 20, 12, 0, 0, 0).getTime();
    expect(boostLine(before, now)).toBeNull();
    const redonated = now + 30 * 86_400_000;
    expect(boostLine(redonated, now)).toContain('Donor boost until');
    expect(boostLine(redonated, now)).toContain('30 days left');
  });

  // Only meaningful where the visitor's zone differs from UTC: a UTC runner cannot tell the two apart, and the
  // first version of this suite could not either.
  it.runIf(new Date(2026, 11, 26, 12, 0, 0, 0).getTimezoneOffset() !== 0)(
    'names the visitor’s own day, not the UTC one',
    () => {
      const justAfterLocalMidnight = new Date(2026, 11, 26, 0, 15, 0, 0).getTime();
      expect(boostLine(justAfterLocalMidnight, justAfterLocalMidnight)).toBe(
        'Boost ended on 2026-12-26. Limits are back to the base rate.',
      );
    },
  );
});

describe('the donation boost line', () => {
  /** Local noon on a chosen day, so "today" and a calendar date mean the same in every time zone the suite runs in. */
  function localNoon(year: number, month: number, day: number): number {
    const noon = new Date(2000, 0, 1, 12, 0, 0, 0);
    noon.setFullYear(year, month, day);
    return noon.getTime();
  }

  const NOON = localNoon(2026, 11, 20);

  async function renderWithBoost(boostUntil: number | null) {
    vi.setSystemTime(NOON);
    const { api, calls } = stubUsage(() => Response.json(usageBody({ boostUntil })));
    render(<UsagePanel api={api} />);
    await settle();
    return { calls };
  }

  it('says when it ends and how long is left while it is live', async () => {
    await renderWithBoost(NOON + 6 * 86_400_000);
    expect(screen.getByText('Donor boost until 2026-12-26 — 6 days left.')).toBeTruthy();
  });

  it('says it ends today on the last day, not a date and a count', async () => {
    await renderWithBoost(NOON + 3 * 3_600_000);
    expect(screen.getByText('Donor boost ends today.')).toBeTruthy();
    expect(screen.queryByText(/days left/)).toBeNull();
  });

  it('says when it ended, and that the limits are back', async () => {
    await renderWithBoost(localNoon(2026, 11, 19));
    expect(screen.getByText('Boost ended on 2026-12-19. Limits are back to the base rate.')).toBeTruthy();
  });

  it('says nothing at all for a tenant that was never boosted', async () => {
    await renderWithBoost(null);
    expect(screen.queryByText(/boost/i)).toBeNull();
  });

  it('turns the sentence over when the boost ends, without asking the server again', async () => {
    // A second and a half of boost left, then two seconds of the panel's own clock: no poll has run yet.
    const { calls } = await renderWithBoost(NOON + 1_500);
    expect(screen.getByText('Donor boost ends today.')).toBeTruthy();
    const before = calls.length;

    await advance(2_000);
    expect(screen.getByText('Boost ended on 2026-12-20. Limits are back to the base rate.')).toBeTruthy();
    expect(calls).toHaveLength(before);
  });
});

describe('the allowance warning line', () => {
  const LINES = [
    "You are halfway through today's allowance.",
    "Three quarters of today's allowance is used.",
    "Most of today's allowance is used.",
    "Today's allowance is spent. Calls are refused until it resets.",
  ];
  const WARNING = /allowance (is|is used|is spent)|halfway through/;

  async function shown(overrides: Record<string, unknown>) {
    const { api } = stubUsage(() => Response.json(usageBody(overrides)));
    const view = render(<UsagePanel api={api} />);
    await settle();
    return view;
  }

  function lines(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll('p'))
      .map((p) => p.textContent ?? '')
      .filter((text) => LINES.includes(text));
  }

  it('says nothing at 49 percent', async () => {
    const { container } = await shown({ used: 9800, remaining: 10200 });
    expect(screen.getByText('49%')).toBeTruthy();
    expect(lines(container)).toEqual([]);
    expect(container.textContent).not.toMatch(WARNING);
  });

  it.each([
    [10000, LINES[0]],
    [15000, LINES[1]],
    [18000, LINES[2]],
  ])('says exactly one matching line at %i of 20000 used', async (used, line) => {
    const { container } = await shown({ used, remaining: 20000 - used });
    expect(lines(container)).toEqual([line]);
  });

  it('announces the crossing instead of only drawing it, because the line appears on its own', async () => {
    // The panel polls, so the line can arrive while a person is on the page. Drawn but not announced, a
    // screen-reader user never hears the one thing this slice exists to say.
    const { container } = await shown({ used: 18000, remaining: 2000 });
    expect(lines(container)).toEqual([LINES[2]]);
    expect(screen.getByRole('status').textContent).toBe(LINES[2]);
    const silent = await shown({ used: 9800, remaining: 10200 });
    expect(silent.container.textContent).not.toMatch(WARNING);
  });

  it('keeps the lower line until the threshold itself is reached', async () => {
    const { container } = await shown({ used: 14999, remaining: 5001 });
    expect(lines(container)).toEqual([LINES[0]]);
  });

  it('says the allowance is spent when remaining is 0, with the bar full', async () => {
    const { container } = await shown({ used: 20000, remaining: 0, pagesRemaining: 0 });
    expect(lines(container)).toEqual([LINES[3]]);
    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('value')).toBe(bar.getAttribute('max'));
  });

  it('does not call 19 units left spent', async () => {
    const { container } = await shown({ limit: 10000, used: 9981, remaining: 19, pagesRemaining: 0 });
    expect(lines(container)).toEqual([LINES[2]]);
  });

  it('mirrors the thresholds the Worker notices at', () => {
    const source = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../../../packages/core/src/notices.ts'),
      'utf8',
    );
    const list = /export const USAGE_NOTICE_PERCENTS = \[([\d,\s]+)\] as const;/.exec(source)?.[1];
    const core = (list ?? '').split(',').map((n) => Number(n.trim()));
    expect(core.length).toBeGreaterThan(0);
    expect([...ALLOWANCE_WARNINGS]).toEqual(core);
  });

  it('shows the no-data state, not NaN, when an older deployment omits remaining', async () => {
    const older = Object.fromEntries(Object.entries(usageBody()).filter(([key]) => key !== 'remaining'));
    const { api } = stubUsage(() => Response.json(older));
    const { container } = render(<UsagePanel api={api} />);
    await settle();
    expect(screen.getByRole('alert').textContent).toBe('The server answered, but not in a shape this page can read.');
    expect(container.textContent).not.toContain('NaN');
    expect(lines(container)).toEqual([]);
  });
});
