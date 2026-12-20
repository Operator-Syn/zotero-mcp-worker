import { useEffect, useRef, useState } from 'react';
import { useMotion } from '~/hooks/usePrefersReducedMotion';
import { environmentFrom, PENDING, readNavigatorHints, type StackView } from '~/lib/paperStack';
import { MIN_VIEWPORT_WIDTH, whyNot3d } from '~/lib/stack';
import type { SceneHandle } from '~/three/scene';

const IDLE_TIMEOUT_MS = 2000;
/** Fixed behind the page: the desk is painted by <html> (app.css), so z-index -1 sits above it and below the content. */
const LIVE = 'pointer-events-none fixed inset-0 -z-10 [&_canvas]:block [&_canvas]:size-full';

/** The scene is a separate chunk, and the server build never sees it: this is the only place that asks for it. */
async function loadScene(): Promise<typeof import('~/three/scene') | null> {
  if (import.meta.env.SSR) return null;
  return import('~/three/scene');
}

/** Cached: a probe context is made once, then released, so toggling motion never piles up contexts. */
let webgl2: boolean | null = null;
function hasWebGL2(): boolean {
  if (webgl2 !== null) return webgl2;
  const probe = document.createElement('canvas');
  const context = probe.getContext('webgl2');
  webgl2 = context !== null;
  context?.getExtension('WEBGL_lose_context')?.loseContext();
  return webgl2;
}

function whenIdle(run: () => void): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(run, 200);
  return () => window.clearTimeout(id);
}

/**
 * The marker for the scroll-driven paper stack. It renders the same empty, fixed, unclickable element on the server and
 * on the first client render; the canvas is added to it from an effect, and only when `whyNot3d` finds no reason not to.
 * `data-paper-stack` says where it is; with `withheld` there is no canvas and the page is the plain page.
 */
export function PaperStack() {
  const { reduced } = useMotion();
  const host = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<StackView>(PENDING);

  useEffect(() => {
    let handle: SceneHandle | null = null;
    let working = false;
    let dead = false;
    let ticket = 0;
    let cancelIdle: (() => void) | null = null;
    const wide = window.matchMedia(`(min-width: ${MIN_VIEWPORT_WIDTH}px)`);

    const stop = () => {
      ticket += 1;
      cancelIdle?.();
      cancelIdle = null;
      working = false;
      handle?.stop();
      handle = null;
    };

    const fail = (reason: 'context-lost' | 'load-failed') => {
      dead = true;
      stop();
      setView({ status: 'withheld', reason });
    };

    const begin = () => {
      working = true;
      ticket += 1;
      const mine = ticket;
      setView(PENDING);
      cancelIdle = whenIdle(() => {
        cancelIdle = null;
        setView({ status: 'loading' });
        loadScene().then(
          (scene) => {
            if (mine !== ticket || scene === null || host.current === null) return;
            working = false;
            const started = scene.startScene(host.current, {
              onRunning: () => setView({ status: 'running' }),
              onIdle: () => setView({ status: 'idle' }),
              onLost: () => fail('context-lost'),
            });
            if (started === null) fail('load-failed');
            else handle = started;
          },
          () => {
            if (mine === ticket) fail('load-failed');
          },
        );
      });
    };

    const evaluate = () => {
      if (dead) return;
      const reason = whyNot3d(
        environmentFrom(reduced, window.innerWidth, hasWebGL2(), readNavigatorHints(window.navigator)),
      );
      if (reason !== null) {
        stop();
        setView({ status: 'withheld', reason });
        return;
      }
      if (handle === null && !working) begin();
    };

    wide.addEventListener('change', evaluate);
    evaluate();
    return () => {
      wide.removeEventListener('change', evaluate);
      stop();
    };
  }, [reduced]);

  // Only a stack that is on its way gets a box. A static, empty element costs the page nothing, so a withheld stack
  // leaves the page rendering exactly as it did: even an empty fixed layer shifts how shadow edges are rasterised.
  const live = view.status === 'loading' || view.status === 'running' || view.status === 'idle';
  return (
    <div
      ref={host}
      aria-hidden="true"
      data-paper-stack={view.status}
      data-paper-stack-reason={view.status === 'withheld' ? view.reason : undefined}
      className={live ? LIVE : undefined}
    />
  );
}
