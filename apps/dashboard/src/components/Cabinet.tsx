import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMotion } from '~/hooks/useMotion';
import { DRAWER_IDS, flagCount, OPEN_SETTLE_MS, type Withheld, whyNoCabinet } from '~/lib/cabinet';
import type { CabinetHandle } from '~/three/cabinetScene';

type View = 'pending' | 'live' | Withheld;

/** The scene is a separate chunk, and the server build never sees it: this is the only place that asks for it. */
async function loadScene(): Promise<typeof import('~/three/cabinetScene') | null> {
  if (import.meta.env.SSR) return null;
  return import('~/three/cabinetScene');
}

/**
 * Whether the browser has WebGL2 at all, without making a context: making one only to find out blocks the main thread
 * until the GPU process answers. The renderer makes the one real context, and a refusal there withholds the cabinet.
 */
function hasWebGL2Api(): boolean {
  return typeof WebGL2RenderingContext === 'function';
}

function drawerFor(id: string): HTMLDetailsElement | null {
  const element = document.getElementById(`drawer-${id}`);
  return element instanceof HTMLDetailsElement ? element : null;
}

/**
 * A filing cabinet standing in the left gutter beside the sheet, one drawer for each of the page's. It is a picture of the
 * real drawers and a pointer shortcut to them, never a control of its own: the real drawers are the native `<details>`
 * beside it, they carry the whole interface, and they work without this.
 *
 * What it does with the page, all of it read from the real drawers so no number is written twice:
 * - a cabinet drawer slides out while its page drawer is open, with the drawer's name and number on its card and one flag
 *   for each thing it holds (`data-label`, `data-tag`, `data-folders`), and wears the wax seal a donation earns when the
 *   page marks it `data-boost`;
 * - the real tab leans its cabinet drawer out on hover and on keyboard focus, and the cabinet drawer marks its real tab;
 * - a press pushes a drawer in, a click toggles the real drawer and brings it into view;
 * - the whole cabinet turns toward the pointer.
 *
 * Hidden from assistive technology for that reason. It renders the same empty box until the scene is ready, and a withheld
 * cabinet (reduced motion, no WebGL2, a window too small, a refused context) simply takes no room.
 */
export function Cabinet() {
  const { reduced } = useMotion();
  const host = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>('pending');

  useEffect(() => {
    // The connected view mounts on the client after its data arrives, so the motion values here are the real ones, and a
    // visitor who turned motion off never fetches the scene.
    const element = host.current;
    if (element === null) return;
    const reason = whyNoCabinet({
      reduced,
      hasWebGL2: hasWebGL2Api(),
      width: window.innerWidth,
      height: window.innerHeight,
    });
    if (reason !== null) {
      setView(reason);
      return;
    }

    let handle: CabinetHandle | null = null;
    let dead = false;
    const cleanups: (() => void)[] = [];

    void loadScene().then(
      (scene) => {
        if (dead || scene === null) return;
        const started = scene.startCabinet(element, {
          onContextLost: () => {
            dead = true;
            setView('context-lost');
          },
        });
        if (started === null) {
          setView('load-failed');
          return;
        }
        const cabinet = started;
        if (import.meta.env.DEV) (window as unknown as { __cab?: unknown }).__cab = cabinet; // TEMP probe, removed before commit
        handle = started;

        const drawers = DRAWER_IDS.map(drawerFor);
        const listen = <T extends EventTarget>(target: T, type: string, run: (event: Event) => void) => {
          target.addEventListener(type, run);
          cleanups.push(() => target.removeEventListener(type, run));
        };

        // What the cabinet shows is read from the page's drawers, on first show and whenever they change it.
        const sync = (index: number) => {
          const drawer = drawers[index];
          if (drawer === undefined || drawer === null) return;
          cabinet.setCard(index, drawer.dataset.label ?? '', drawer.dataset.tag ?? '');
          cabinet.setFolders(index, flagCount(drawer.dataset.folders));
          // A donation's wax seal stands on the drawer the page marks boosted, and nowhere else.
          cabinet.setSeal(index, drawer.dataset.boost === 'true');
        };

        // Hover has two sources, the pointer on the cabinet and the real tab (pointer or keyboard focus), and the cabinet
        // leans a drawer out for either. Only the cabinet's own pointer marks a real tab, so the two never chase each other.
        const hover: { cabinet: number | null; tab: number | null } = { cabinet: null, tab: null };
        const showHover = () => {
          cabinet.setHover(hover.cabinet ?? hover.tab);
          for (const [index, drawer] of drawers.entries()) {
            drawer?.toggleAttribute('data-cabinet-hover', hover.cabinet === index);
          }
        };

        for (const [index, drawer] of drawers.entries()) {
          if (drawer === null) continue;
          cabinet.setOpen(index, drawer.open);
          sync(index);
          listen(drawer, 'toggle', () => cabinet.setOpen(index, drawer.open));
          const watcher = new MutationObserver(() => sync(index));
          watcher.observe(drawer, {
            attributes: true,
            attributeFilter: ['data-tag', 'data-label', 'data-folders', 'data-boost'],
          });
          cleanups.push(() => watcher.disconnect());

          const tab = drawer.firstElementChild;
          if (tab !== null) {
            const enter = () => {
              hover.tab = index;
              showHover();
            };
            const leave = () => {
              if (hover.tab === index) hover.tab = null;
              showHover();
            };
            listen(tab, 'pointerenter', enter);
            listen(tab, 'pointerleave', leave);
            listen(tab, 'focusin', enter);
            listen(tab, 'focusout', leave);
          }
        }
        // The card's pen face may arrive after the first paint; write the cards again once it has.
        void document.fonts?.load('48px "Reenie Beanie"').then(() => {
          for (const index of drawers.keys()) {
            const drawer = drawers[index];
            if (drawer !== undefined && drawer !== null) {
              cabinet.setCard(index, '', '');
              sync(index);
            }
          }
        });

        const under = (event: MouseEvent) => cabinet.pick(event.clientX, event.clientY);
        listen(element, 'pointermove', (event) => {
          const index = under(event as MouseEvent);
          hover.cabinet = index;
          element.dataset.pointer = index === null ? 'away' : 'drawer';
          showHover();
        });
        listen(element, 'pointerleave', () => {
          hover.cabinet = null;
          element.dataset.pointer = 'away';
          cabinet.setPress(null);
          showHover();
        });
        listen(element, 'pointerdown', (event) => {
          if ((event as PointerEvent).button !== 0) return;
          cabinet.setPress(under(event as MouseEvent));
        });
        for (const type of ['pointerup', 'pointercancel']) listen(window, type, () => cabinet.setPress(null));
        listen(element, 'click', (event) => {
          const index = under(event as MouseEvent);
          const drawer = index === null ? null : (drawers[index] ?? null);
          if (drawer === null) return;
          // A click toggles the drawer, like the thing it draws, and an opening goes to that section: the drawer is brought to
          // the top of the window. A drawer that was shut grows as it opens, and a scroll worked out before the page had grown
          // stops short for one near the foot, so it scrolls again when the opening has finished. A closing moves nothing: the
          // person shutting a drawer is already looking at it.
          const opening = !drawer.open;
          drawer.open = opening;
          if (!opening) return;
          const bringIntoView = () => drawer.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
          bringIntoView();
          const finish = () => {
            window.clearTimeout(fallback);
            drawer.removeEventListener('transitionend', onEnd);
            bringIntoView();
          };
          const onEnd = (ended: Event) => {
            if ((ended as TransitionEvent).pseudoElement === '::details-content') finish();
          };
          // No transition fires when motion is off or the browser has no ::details-content; the longest the page lets a
          // transition run is a little over half a second.
          const fallback = window.setTimeout(finish, OPEN_SETTLE_MS);
          drawer.addEventListener('transitionend', onEnd);
          cleanups.push(() => {
            window.clearTimeout(fallback);
            drawer.removeEventListener('transitionend', onEnd);
          });
        });

        // The cabinet turns toward the pointer, wherever on the page it is: the offset from its own centre, in pixels.
        listen(window, 'pointermove', (event) => {
          const box = element.getBoundingClientRect();
          const { clientX, clientY } = event as PointerEvent;
          cabinet.lean(clientX - (box.left + box.width / 2), clientY - (box.top + box.height / 2));
        });
        listen(document.documentElement, 'pointerleave', () => cabinet.lean(0, 0));

        const observer = new ResizeObserver(() => cabinet.resize());
        observer.observe(element);
        cleanups.push(() => observer.disconnect());
        setView('live');
      },
      () => {
        if (!dead) setView('load-failed');
      },
    );

    return () => {
      dead = true;
      for (const clean of cleanups) clean();
      for (const id of DRAWER_IDS) drawerFor(id)?.removeAttribute('data-cabinet-hover');
      handle?.stop();
      handle = null;
    };
  }, [reduced]);

  // Fixed to the window beside the sheet, so it goes into <body>: a transformed ancestor (the sheet leans) would otherwise
  // make `fixed` mean "fixed to the sheet". The connected view only exists on the client, never in the server render.
  if (typeof document === 'undefined') return null;
  return createPortal(<div ref={host} aria-hidden="true" className="cabinet" data-cabinet={view} />, document.body);
}
