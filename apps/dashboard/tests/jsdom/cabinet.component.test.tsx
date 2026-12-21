import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectPage } from '~/components/ConnectPage';
import { setMotionChoice } from '~/hooks/useMotion';
import { createConnectApi } from '~/lib/api';
import { MIN_HEIGHT, MIN_WIDTH, OPEN_SETTLE_MS } from '~/lib/cabinet';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * The cabinet beside the drawers, with the scene replaced by a recorder: a test cannot draw, but it can hold everything the
 * page decides, which is when to start, what to tell the scene, and what to do with a pointer, a press, a click and a key.
 */

const scene = vi.hoisted(() => {
  const handle = {
    setOpen: vi.fn(),
    setHover: vi.fn(),
    setPress: vi.fn(),
    setCard: vi.fn(),
    setFolders: vi.fn(),
    setSeal: vi.fn(),
    lean: vi.fn(),
    pick: vi.fn((): number | null => null),
    resize: vi.fn(),
    stop: vi.fn(),
  };
  const state = { hooks: null as null | { onContextLost: () => void }, refuse: false };
  const startCabinet = vi.fn((_host: HTMLElement, hooks: { onContextLost: () => void }) => {
    state.hooks = hooks;
    return state.refuse ? null : handle;
  });
  return { handle, state, startCabinet };
});
vi.mock('~/three/cabinetScene', () => ({ startCabinet: scene.startCabinet }));

const MCP = PRODUCTION_ORIGINS.mcp;
const ADDRESS = mcpEndpoint(PRODUCTION_ORIGINS);
const IDS = ['usage', 'tokens', 'next', 'grants', 'libraries'] as const;
const CONNECTED = {
  connected: true,
  zoteroUserId: '12345',
  permissions: { user: { library: true, write: false, files: true, notes: true }, groups: {} },
  libraries: [
    { type: 'user', id: '12345', name: 'Reader', permissions: { library: true, write: false } },
    { type: 'group', id: '98765', name: 'Shared Lab', permissions: { library: true, write: true } },
  ],
};

function mount(state: unknown = CONNECTED) {
  const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === '/connect/state') return Response.json(state);
    if (path === '/connect/usage')
      return Response.json({
        limit: 10000,
        used: 3800,
        readCalls: 38,
        pages: 0,
        remaining: 6200,
        pagesRemaining: 310,
        resetAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
        boostUntil: null,
      });
    if (path === '/connect/tokens')
      return Response.json({
        connected: true,
        limit: 5,
        tokens: [
          { id: 'a'.repeat(16), label: 'Claude Desktop', createdAt: '2026-12-20T10:00:00.000Z', lastUsedAt: null },
        ],
      });
    throw new Error(`unexpected call: ${path}`);
  });
  const api = createConnectApi(MCP, fetchStub as unknown as typeof fetch);
  return render(<ConnectPage api={api} signInHref={signInUrl(PRODUCTION_ORIGINS)} mcpAddress={ADDRESS} />);
}

const strip = () => {
  const element = document.querySelector('.cabinet');
  if (!(element instanceof HTMLElement)) throw new Error('no cabinet');
  return element;
};
const drawer = (id: string) => document.getElementById(`drawer-${id}`) as HTMLDetailsElement;
const tab = (id: string) => drawer(id).firstElementChild as HTMLElement;
const settle = () => act(async () => {});
const ready = async () => {
  await screen.findByText(/used, resets in/);
  await within(drawer('tokens')).findByText('1 of 5 tokens');
  await settle();
};
const setWindow = (width: number, height: number) => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
};

const scrollIntoView = vi.fn();

beforeEach(() => {
  scene.startCabinet.mockClear();
  for (const spy of Object.values(scene.handle)) spy.mockClear();
  scrollIntoView.mockClear();
  scene.handle.pick.mockImplementation(() => null);
  scene.state.refuse = false;
  scene.state.hooks = null;
  vi.stubGlobal('WebGL2RenderingContext', class {});
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  setWindow(1280, 800);
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('the cabinet starts', () => {
  it('draws once the drawers are on the page, and tells the scene what each drawer holds', async () => {
    mount();
    await ready();

    expect(scene.startCabinet).toHaveBeenCalledTimes(1);
    expect(strip().dataset.cabinet).toBe('live');
    // Only the allowance starts open.
    expect(scene.handle.setOpen.mock.calls).toEqual([
      [0, true],
      [1, false],
      [2, false],
      [3, false],
      [4, false],
    ]);
    const lastCard = new Map(scene.handle.setCard.mock.calls.map(([index, label, value]) => [index, [label, value]]));
    expect(lastCard.get(0)).toEqual(['allowance', '38%']);
    expect(lastCard.get(1)).toEqual(['tokens', '1 / 5']);
    expect(lastCard.get(2)).toEqual(['setup', '4 steps']);
    expect(lastCard.get(3)).toEqual(['key', 'read']);
    expect(lastCard.get(4)).toEqual(['libraries', '2']);
    const flags = new Map(scene.handle.setFolders.mock.calls.map(([index, count]) => [index, count]));
    expect(flags.get(0)).toBe(2);
    expect(flags.get(1)).toBe(1);
    expect(flags.get(2)).toBe(4);
    expect(flags.get(4)).toBe(2);
  });

  it('stands outside the page’s own column, in the body, so a leaning sheet cannot carry it', async () => {
    mount();
    await ready();
    expect(strip().parentElement).toBe(document.body);
  });

  it('is hidden from assistive technology, because the real drawers are the interface', async () => {
    mount();
    await ready();
    expect(strip().getAttribute('aria-hidden')).toBe('true');
    expect(strip().hasAttribute('tabindex')).toBe(false);
  });

  it('takes everything on a card from the page drawer’s own attributes, so a number is never written twice', async () => {
    mount();
    await ready();
    expect(drawer('usage').dataset).toMatchObject({ label: 'allowance', tag: '38%', folders: '2' });
    expect(drawer('tokens').dataset).toMatchObject({ label: 'tokens', tag: '1 / 5', folders: '1' });
    expect(drawer('next').dataset).toMatchObject({ label: 'setup', tag: '4 steps', folders: '4' });
    expect(drawer('grants').dataset).toMatchObject({ label: 'key', tag: 'read' });
    expect(Number(drawer('grants').dataset.folders)).toBeGreaterThan(0);
    expect(drawer('libraries').dataset).toMatchObject({ label: 'libraries', tag: '2', folders: '2' });
  });
});

describe('the cabinet follows the page', () => {
  it('slides a drawer out when its page drawer opens, and back when it shuts', async () => {
    mount();
    await ready();
    scene.handle.setOpen.mockClear();

    await userEvent.click(tab('grants'));
    expect(scene.handle.setOpen).toHaveBeenLastCalledWith(3, true);
    await userEvent.click(tab('grants'));
    expect(scene.handle.setOpen).toHaveBeenLastCalledWith(3, false);
  });

  it('stands the wax seal on the drawer the page marks boosted, and takes it off again', async () => {
    mount();
    await ready();

    // Only the allowance drawer has one, and it starts without it: nobody has donated yet.
    const sealCalls = scene.handle.setSeal.mock.calls;
    // Every drawer is offered the seal and none of them takes it.
    expect(sealCalls.every(([, on]) => on === false)).toBe(true);
    expect([...new Set(sealCalls.map(([index]) => index))]).toEqual([0, 1, 2, 3, 4]);

    // A live boost marks its page drawer, and the cabinet is told on the next pass of the watcher.
    const usage = document.getElementById('drawer-usage') as HTMLElement;
    scene.handle.setSeal.mockClear();
    await act(async () => {
      usage.dataset.boost = 'true';
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(scene.handle.setSeal).toHaveBeenLastCalledWith(0, true));

    // When it ends the page stops marking it, and the seal comes off.
    scene.handle.setSeal.mockClear();
    await act(async () => {
      usage.removeAttribute('data-boost');
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(scene.handle.setSeal).toHaveBeenLastCalledWith(0, false));
  });

  it('rewrites a card, and its flags, when the page drawer’s attributes change', async () => {
    mount();
    await ready();
    scene.handle.setCard.mockClear();
    scene.handle.setFolders.mockClear();

    await act(async () => {
      drawer('usage').dataset.tag = '99%';
      drawer('usage').dataset.folders = '6';
    });
    expect(scene.handle.setCard).toHaveBeenCalledWith(0, 'allowance', '99%');
    expect(scene.handle.setFolders).toHaveBeenCalledWith(0, 6);
  });

  it('never asks for more flags than a front has room for, nor for a fraction', async () => {
    mount();
    await ready();
    await act(async () => {
      drawer('libraries').dataset.folders = '40';
    });
    expect(scene.handle.setFolders).toHaveBeenLastCalledWith(4, 6);
    await act(async () => {
      drawer('libraries').dataset.folders = '2.8';
    });
    expect(scene.handle.setFolders).toHaveBeenLastCalledWith(4, 2);
  });
});

describe('the cabinet answers the pointer', () => {
  it('goes to a section: a click opens its page drawer and scrolls it to the top of the window', async () => {
    mount();
    await ready();

    scene.handle.pick.mockImplementation(() => 3);
    await userEvent.click(strip());
    expect(drawer('grants').open).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'start', behavior: 'smooth' });
    // It is that drawer that was scrolled to, not another.
    expect(scrollIntoView.mock.contexts[0]).toBe(drawer('grants'));
  });

  it('toggles: a second click shuts the drawer and moves nothing, and a third opens it again', async () => {
    mount();
    await ready();

    scene.handle.pick.mockImplementation(() => 3);
    await userEvent.click(strip());
    expect(drawer('grants').open).toBe(true);
    scrollIntoView.mockClear();

    await userEvent.click(strip());
    expect(drawer('grants').open).toBe(false);
    // A person shutting a drawer is looking at it; there is nothing to bring into view.
    expect(scrollIntoView).not.toHaveBeenCalled();

    await userEvent.click(strip());
    expect(drawer('grants').open).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('shuts a drawer that was open from the start on one click, without scrolling', async () => {
    mount();
    await ready();
    expect(drawer('usage').open).toBe(true);

    scene.handle.pick.mockImplementation(() => 0);
    await userEvent.click(strip());
    expect(drawer('usage').open).toBe(false);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('does not schedule a second scroll when the only thing it did was shut a drawer', async () => {
    mount();
    await ready();
    scene.handle.pick.mockImplementation(() => 0);
    vi.useFakeTimers();
    try {
      fireEvent.click(strip());
      expect(drawer('usage').open).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(OPEN_SETTLE_MS * 3);
      });
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('scrolls again when the drawer has finished opening, because the page grew while it did', async () => {
    mount();
    await ready();

    scene.handle.pick.mockImplementation(() => 4);
    await userEvent.click(strip());
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // The browser says the opening has finished: the content box's transition, reported on the drawer.
    const ended = new Event('transitionend');
    Object.defineProperty(ended, 'pseudoElement', { value: '::details-content' });
    await act(async () => {
      drawer('libraries').dispatchEvent(ended);
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'start', behavior: 'smooth' });

    // Once only: a later transition of the same drawer does not move the page again.
    await act(async () => {
      drawer('libraries').dispatchEvent(ended);
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it('ignores a transition that is not the drawer’s opening', async () => {
    mount();
    await ready();

    scene.handle.pick.mockImplementation(() => 4);
    await userEvent.click(strip());
    const other = new Event('transitionend');
    Object.defineProperty(other, 'pseudoElement', { value: '' });
    await act(async () => {
      drawer('libraries').dispatchEvent(other);
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('scrolls again after the settle time when no transition ever fires, as with motion off', async () => {
    mount();
    await ready();
    scene.handle.pick.mockImplementation(() => 2);
    // The clock is faked only now: the page above needed real timers to get ready.
    vi.useFakeTimers();
    try {
      fireEvent.click(strip());
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.advanceTimersByTime(OPEN_SETTLE_MS - 1);
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.advanceTimersByTime(2);
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      // And only once.
      await act(async () => {
        vi.advanceTimersByTime(OPEN_SETTLE_MS * 3);
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not scroll after the cabinet has gone, when a click was still waiting for the drawer to open', async () => {
    const view = mount();
    await ready();
    scene.handle.pick.mockImplementation(() => 2);
    vi.useFakeTimers();
    try {
      fireEvent.click(strip());
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      view.unmount();
      await act(async () => {
        vi.advanceTimersByTime(OPEN_SETTLE_MS * 2);
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing when a click lands on the cabinet but not on a drawer', async () => {
    mount();
    await ready();
    const before = IDS.map((id) => drawer(id).open);

    scene.handle.pick.mockImplementation(() => null);
    await userEvent.click(strip());
    expect(IDS.map((id) => drawer(id).open)).toEqual(before);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('leans a drawer out under the pointer, marks its real tab, and puts both back when the pointer leaves', async () => {
    mount();
    await ready();

    scene.handle.pick.mockImplementation(() => 1);
    await userEvent.hover(strip());
    expect(scene.handle.setHover).toHaveBeenLastCalledWith(1);
    expect(strip().dataset.pointer).toBe('drawer');
    expect(drawer('tokens').hasAttribute('data-cabinet-hover')).toBe(true);
    expect(drawer('usage').hasAttribute('data-cabinet-hover')).toBe(false);

    await userEvent.unhover(strip());
    expect(scene.handle.setHover).toHaveBeenLastCalledWith(null);
    expect(strip().dataset.pointer).toBe('away');
    expect(document.querySelector('[data-cabinet-hover]')).toBeNull();
  });

  it('pushes a drawer in while it is pressed, and lets go on release anywhere, so a drag off it cannot leave it stuck', async () => {
    mount();
    await ready();

    scene.handle.pick.mockImplementation(() => 2);
    fireEvent.pointerDown(strip(), { button: 0 });
    expect(scene.handle.setPress).toHaveBeenLastCalledWith(2);
    fireEvent.pointerUp(window);
    expect(scene.handle.setPress).toHaveBeenLastCalledWith(null);

    fireEvent.pointerDown(strip(), { button: 0 });
    fireEvent.pointerCancel(window);
    expect(scene.handle.setPress).toHaveBeenLastCalledWith(null);
    fireEvent.pointerDown(strip(), { button: 0 });
    fireEvent.pointerLeave(strip());
    expect(scene.handle.setPress).toHaveBeenLastCalledWith(null);
  });

  it('ignores a press that is not the primary button', async () => {
    mount();
    await ready();
    scene.handle.pick.mockImplementation(() => 2);
    scene.handle.setPress.mockClear();
    fireEvent.pointerDown(strip(), { button: 2 });
    expect(scene.handle.setPress).not.toHaveBeenCalledWith(2);
  });

  it('turns toward the pointer wherever it is on the page, by its offset from the cabinet', async () => {
    mount();
    await ready();
    scene.handle.lean.mockClear();

    fireEvent.pointerMove(window, { clientX: 300, clientY: -120 });
    // The test window has no layout, so the cabinet's centre is the origin and the offset is the pointer's position.
    expect(scene.handle.lean).toHaveBeenLastCalledWith(300, -120);
    fireEvent.pointerLeave(document.documentElement);
    expect(scene.handle.lean).toHaveBeenLastCalledWith(0, 0);
  });
});

describe('the real tabs answer too', () => {
  it('leans its cabinet drawer out when the tab is pointed at, and back when it is not', async () => {
    mount();
    await ready();

    fireEvent.pointerEnter(tab('libraries'));
    expect(scene.handle.setHover).toHaveBeenLastCalledWith(4);
    fireEvent.pointerLeave(tab('libraries'));
    expect(scene.handle.setHover).toHaveBeenLastCalledWith(null);
  });

  it('does the same for keyboard focus, which is how a person without a pointer meets the cabinet', async () => {
    mount();
    await ready();

    fireEvent.focusIn(tab('grants'));
    expect(scene.handle.setHover).toHaveBeenLastCalledWith(3);
    fireEvent.focusOut(tab('grants'));
    expect(scene.handle.setHover).toHaveBeenLastCalledWith(null);
  });

  it('does not mark a tab from its own hover, only from the cabinet’s, so the two never chase each other', async () => {
    mount();
    await ready();
    fireEvent.pointerEnter(tab('next'));
    expect(drawer('next').hasAttribute('data-cabinet-hover')).toBe(false);
  });

  it('lets the cabinet’s own pointer win when both are on different drawers', async () => {
    mount();
    await ready();
    fireEvent.pointerEnter(tab('libraries'));
    scene.handle.pick.mockImplementation(() => 0);
    await userEvent.hover(strip());
    expect(scene.handle.setHover).toHaveBeenLastCalledWith(0);
    await userEvent.unhover(strip());
    // The tab is still pointed at, so its drawer leans out again.
    expect(scene.handle.setHover).toHaveBeenLastCalledWith(4);
  });
});

describe('the cabinet is withheld, and the page is whole without it', () => {
  async function withheldFor(reason: string) {
    await screen.findByText(/used, resets in/);
    await settle();
    expect(scene.startCabinet).not.toHaveBeenCalled();
    expect(strip().dataset.cabinet).toBe(reason);
    // Every drawer is still there, still native, still the way in.
    for (const id of IDS) expect(drawer(id).tagName).toBe('DETAILS');
  }

  it('when the visitor turned motion off', async () => {
    setMotionChoice('off');
    mount();
    await withheldFor('reduced-motion');
  });

  it('when the browser has no WebGL2', async () => {
    vi.stubGlobal('WebGL2RenderingContext', undefined);
    mount();
    await withheldFor('no-webgl2');
  });

  it('when the window is too narrow to leave a gutter for it', async () => {
    setWindow(MIN_WIDTH - 1, 800);
    mount();
    await withheldFor('narrow');
  });

  it('when the window is too short to make the column legible', async () => {
    setWindow(1280, MIN_HEIGHT - 1);
    mount();
    await withheldFor('short');
  });

  it('when the GPU refuses a context', async () => {
    scene.state.refuse = true;
    mount();
    await screen.findByText(/used, resets in/);
    await settle();
    expect(scene.startCabinet).toHaveBeenCalledTimes(1);
    expect(strip().dataset.cabinet).toBe('load-failed');
  });

  it('when the GPU takes the context away later', async () => {
    mount();
    await ready();
    expect(strip().dataset.cabinet).toBe('live');

    await act(async () => scene.state.hooks?.onContextLost());
    expect(strip().dataset.cabinet).toBe('context-lost');
  });

  it('is not drawn at all until every drawer exists, so a partial page never gets a cabinet with a hole in it', async () => {
    mount({ ...CONNECTED, libraries: null });
    await screen.findByText(/used, resets in/);
    await settle();
    expect(document.querySelector('.cabinet')).toBeNull();
    expect(scene.startCabinet).not.toHaveBeenCalled();
  });
});

describe('the cabinet lets go', () => {
  it('stops the scene, and takes its marks off the page, when the page goes away', async () => {
    const view = mount();
    await ready();
    scene.handle.pick.mockImplementation(() => 1);
    await userEvent.hover(strip());
    expect(document.querySelector('[data-cabinet-hover]')).not.toBeNull();
    expect(scene.handle.stop).not.toHaveBeenCalled();

    view.unmount();
    expect(scene.handle.stop).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-cabinet-hover]')).toBeNull();
    expect(document.querySelector('.cabinet')).toBeNull();
  });

  it('stops listening to the window, so a pointer moving over a page that has no cabinet costs nothing', async () => {
    const view = mount();
    await ready();
    view.unmount();
    scene.handle.lean.mockClear();
    scene.handle.setPress.mockClear();

    fireEvent.pointerMove(window, { clientX: 5, clientY: 5 });
    fireEvent.pointerUp(window);
    expect(scene.handle.lean).not.toHaveBeenCalled();
    expect(scene.handle.setPress).not.toHaveBeenCalled();
  });

  it('takes its marks off the drawers that stay, when only the cabinet goes', async () => {
    mount();
    await ready();
    scene.handle.pick.mockImplementation(() => 1);
    await userEvent.hover(strip());
    expect(drawer('tokens').hasAttribute('data-cabinet-hover')).toBe(true);

    // The page and its drawers stay; only the cabinet stops, as when the visitor switches motion off.
    await act(async () => setMotionChoice('off'));
    expect(drawer('tokens')).toBeTruthy();
    expect(document.querySelector('[data-cabinet-hover]')).toBeNull();
  });

  it('stops the scene when the visitor turns motion off while it is running, and does not start another', async () => {
    mount();
    await ready();
    expect(scene.startCabinet).toHaveBeenCalledTimes(1);

    await act(async () => setMotionChoice('off'));
    expect(scene.handle.stop).toHaveBeenCalledTimes(1);
    expect(strip().dataset.cabinet).toBe('reduced-motion');
    expect(scene.startCabinet).toHaveBeenCalledTimes(1);
  });
});
