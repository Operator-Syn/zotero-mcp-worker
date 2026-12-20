import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectPage } from '~/components/ConnectPage';
import { setMotionChoice } from '~/hooks/useMotion';
import { createConnectApi } from '~/lib/api';
import { mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';

/**
 * The cabinet above the drawers, with the scene replaced by a recorder: a test cannot draw, but it can hold everything the
 * page decides, which is when to start, what to tell the scene and what to do with a click.
 */

const scene = vi.hoisted(() => {
  const handle = {
    setOpen: vi.fn(),
    setHover: vi.fn(),
    setCard: vi.fn(),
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
  if (!(element instanceof HTMLElement)) throw new Error('no cabinet strip');
  return element;
};
const drawer = (id: string) => document.getElementById(`drawer-${id}`) as HTMLDetailsElement;
const settle = () => act(async () => {});

beforeEach(() => {
  scene.startCabinet.mockClear();
  for (const spy of Object.values(scene.handle)) spy.mockClear();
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
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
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
    await screen.findByText(/used · resets in/);
    await settle();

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
    const cards = new Map(scene.handle.setCard.mock.calls.map(([index, text]) => [index, text]));
    expect(cards.get(0)).toBe('38%');
    expect(cards.get(2)).toBe('setup');
    expect(cards.get(3)).toBe('read');
    expect(cards.get(4)).toBe('2');
  });

  it('is hidden from assistive technology, because the real drawers are the interface', async () => {
    mount();
    await screen.findByText(/used · resets in/);
    expect(strip().getAttribute('aria-hidden')).toBe('true');
    expect(strip().hasAttribute('tabindex')).toBe(false);
  });

  it('takes the card text from the page drawer’s own tag, so a number is never written twice', async () => {
    mount();
    await screen.findByText(/38% used/);
    await within(drawer('tokens')).findByText('1 of 5 tokens');
    expect(drawer('usage').dataset.tag).toBe('38%');
    expect(drawer('tokens').dataset.tag).toBe('1 / 5');
    expect(drawer('next').dataset.tag).toBe('setup');
    expect(drawer('grants').dataset.tag).toBe('read');
    expect(drawer('libraries').dataset.tag).toBe('2');
  });
});

describe('the cabinet follows the page, and the page leads', () => {
  it('slides a drawer out when its page drawer opens, and back when it shuts', async () => {
    mount();
    await screen.findByText(/used · resets in/);
    await settle();
    scene.handle.setOpen.mockClear();

    const summary = drawer('grants').querySelector('summary') as HTMLElement;
    await userEvent.click(summary);
    expect(scene.handle.setOpen).toHaveBeenLastCalledWith(3, true);
    await userEvent.click(summary);
    expect(scene.handle.setOpen).toHaveBeenLastCalledWith(3, false);
  });

  it('opens the page drawer when the cabinet drawer is clicked, and shuts it on a second click', async () => {
    mount();
    await screen.findByText(/used · resets in/);
    await settle();

    scene.handle.pick.mockImplementation(() => 3);
    await userEvent.click(strip());
    expect(drawer('grants').open).toBe(true);
    await userEvent.click(strip());
    expect(drawer('grants').open).toBe(false);
  });

  it('does nothing when a click lands on the cabinet but not on a drawer', async () => {
    mount();
    await screen.findByText(/used · resets in/);
    await settle();
    const before = ['usage', 'tokens', 'next', 'grants', 'libraries'].map((id) => drawer(id).open);

    scene.handle.pick.mockImplementation(() => null);
    await userEvent.click(strip());
    expect(['usage', 'tokens', 'next', 'grants', 'libraries'].map((id) => drawer(id).open)).toEqual(before);
  });

  it('leans a drawer out under the pointer, and puts it back when the pointer leaves', async () => {
    mount();
    await screen.findByText(/used · resets in/);
    await settle();

    scene.handle.pick.mockImplementation(() => 1);
    await userEvent.hover(strip());
    expect(scene.handle.setHover).toHaveBeenLastCalledWith(1);
    expect(strip().dataset.pointer).toBe('drawer');
    await userEvent.unhover(strip());
    expect(scene.handle.setHover).toHaveBeenLastCalledWith(null);
    expect(strip().dataset.pointer).toBe('away');
  });

  it('rewrites a card when the page drawer’s tag changes', async () => {
    mount();
    await screen.findByText(/38% used/);
    await settle();
    scene.handle.setCard.mockClear();

    await act(async () => {
      drawer('usage').dataset.tag = '99%';
    });
    expect(scene.handle.setCard).toHaveBeenCalledWith(0, '99%');
  });
});

describe('the cabinet is withheld, and the page is whole without it', () => {
  async function withheldFor(reason: string) {
    await screen.findByText(/used · resets in/);
    await settle();
    expect(scene.startCabinet).not.toHaveBeenCalled();
    expect(strip().dataset.cabinet).toBe(reason);
    // Every drawer is still there, still native, still the way in.
    for (const id of ['usage', 'tokens', 'next', 'grants', 'libraries']) expect(drawer(id).tagName).toBe('DETAILS');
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

  it('when the window is too narrow to make five drawers of it', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 639 });
    mount();
    await withheldFor('narrow');
  });

  it('when the GPU refuses a context', async () => {
    scene.state.refuse = true;
    mount();
    await screen.findByText(/used · resets in/);
    await settle();
    expect(scene.startCabinet).toHaveBeenCalledTimes(1);
    expect(strip().dataset.cabinet).toBe('load-failed');
  });

  it('when the GPU takes the context away later', async () => {
    mount();
    await screen.findByText(/used · resets in/);
    await settle();
    expect(strip().dataset.cabinet).toBe('live');

    await act(async () => scene.state.hooks?.onContextLost());
    expect(strip().dataset.cabinet).toBe('context-lost');
  });

  it('is not drawn at all until every drawer exists, so a partial page never gets a cabinet with a hole in it', async () => {
    mount({ ...CONNECTED, libraries: null });
    await screen.findByText(/used · resets in/);
    await settle();
    expect(document.querySelector('.cabinet')).toBeNull();
    expect(scene.startCabinet).not.toHaveBeenCalled();
  });
});

describe('the cabinet lets go', () => {
  it('stops the scene when the page goes away, so nothing keeps drawing for a page that is not there', async () => {
    const view = mount();
    await screen.findByText(/used · resets in/);
    await settle();
    expect(scene.handle.stop).not.toHaveBeenCalled();

    view.unmount();
    expect(scene.handle.stop).toHaveBeenCalledTimes(1);
  });

  it('stops the scene when the visitor turns motion off while it is running, and does not start another', async () => {
    mount();
    await screen.findByText(/used · resets in/);
    await settle();
    expect(scene.startCabinet).toHaveBeenCalledTimes(1);

    await act(async () => setMotionChoice('off'));
    expect(scene.handle.stop).toHaveBeenCalledTimes(1);
    expect(strip().dataset.cabinet).toBe('reduced-motion');
    expect(scene.startCabinet).toHaveBeenCalledTimes(1);
  });
});
