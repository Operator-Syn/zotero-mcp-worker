import { useEffect, useRef, useState } from 'react';
import { useMotion } from '~/hooks/useMotion';
import { DRAWER_IDS, type Withheld, whyNoCabinet } from '~/lib/cabinet';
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
 * A filing cabinet above the drawers, one small drawer for each of the page's. It is a picture of the real drawers and
 * a pointer shortcut to them, never a control of its own: the real drawers are the native `<details>` below, they carry
 * the whole interface, and they work without this. Each cabinet drawer slides out while its page drawer is open, and
 * its card is read from the page drawer's own `data-tag`, so there is no second copy of any number.
 *
 * Hidden from assistive technology for that reason. It renders the same empty box until the scene is ready, and a
 * withheld cabinet (reduced motion, no WebGL2, a narrow window, a refused context) simply takes no room.
 */
export function CabinetStrip() {
  const { reduced } = useMotion();
  const host = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>('pending');

  useEffect(() => {
    // The connected view mounts on the client after its data arrives, so the motion values here are the real ones, and a
    // visitor who turned motion off never fetches the scene.
    const element = host.current;
    if (element === null) return;
    const reason = whyNoCabinet({ reduced, hasWebGL2: hasWebGL2Api(), width: window.innerWidth });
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
        handle = started;

        const drawers = DRAWER_IDS.map(drawerFor);
        const syncCard = (index: number) => handle?.setCard(index, drawers[index]?.dataset.tag ?? '');

        for (const [index, drawer] of drawers.entries()) {
          if (drawer === null) continue;
          handle.setOpen(index, drawer.open);
          syncCard(index);
          const onToggle = () => handle?.setOpen(index, drawer.open);
          drawer.addEventListener('toggle', onToggle);
          const watcher = new MutationObserver(() => syncCard(index));
          watcher.observe(drawer, { attributes: true, attributeFilter: ['data-tag'] });
          cleanups.push(() => {
            drawer.removeEventListener('toggle', onToggle);
            watcher.disconnect();
          });
        }
        // The card's pen face may arrive after the first paint; write the cards again once it has.
        void document.fonts?.load('48px "Reenie Beanie"').then(() => {
          for (const index of drawers.keys()) syncCard(index);
        });

        const onMove = (event: PointerEvent) => {
          const index = handle?.pick(event.clientX, event.clientY) ?? null;
          handle?.setHover(index);
          element.dataset.pointer = index === null ? 'away' : 'drawer';
        };
        const onLeave = () => {
          handle?.setHover(null);
          element.dataset.pointer = 'away';
        };
        const onClick = (event: MouseEvent) => {
          const index = handle?.pick(event.clientX, event.clientY) ?? null;
          const drawer = index === null ? null : (drawers[index] ?? null);
          if (drawer !== null) drawer.open = !drawer.open;
        };
        element.addEventListener('pointermove', onMove);
        element.addEventListener('pointerleave', onLeave);
        element.addEventListener('click', onClick);
        cleanups.push(() => {
          element.removeEventListener('pointermove', onMove);
          element.removeEventListener('pointerleave', onLeave);
          element.removeEventListener('click', onClick);
        });

        const observer = new ResizeObserver(() => handle?.resize());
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
      handle?.stop();
      handle = null;
    };
  }, [reduced]);

  return <div ref={host} aria-hidden="true" className="cabinet" data-cabinet={view} />;
}
