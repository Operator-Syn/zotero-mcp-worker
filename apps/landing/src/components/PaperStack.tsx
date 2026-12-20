import { useEffect, useRef, useState } from 'react';
import { useMotion } from '~/hooks/usePrefersReducedMotion';
import { environmentFrom, PENDING, readNavigatorHints, type StackView } from '~/lib/paperStack';
import { whyNot3d } from '~/lib/stack';
import type { SceneHandle } from '~/three/scene';

/** Which scene stands behind the page: the stack of sheets on the homepage, the unrolling contract on the legal pages. */
export type SceneName = 'stack' | 'contract';

/**
 * Fixed behind the page: the desk is painted by <html> (app.css), so z-index -1 sits above it and below the content.
 * The canvas fills the host through CSS and the scene sizes only its drawing buffer, so the box cannot go stale when a
 * resize is too small to re-lay out (the URL bar sliding on a phone).
 */
const LIVE = 'pointer-events-none fixed inset-0 h-lvh [&_canvas]:block [&_canvas]:size-full';
/** The stack stands behind the page; the contract's rollers are drawn over the ends of the paper (below the header). */
const BEHIND = '-z-10';
const OVER = 'z-30';

/** The scene is a separate chunk, and the server build never sees it: this is the only place that asks for it. */
async function loadScene(name: SceneName): Promise<typeof import('~/three/scene') | null> {
  if (import.meta.env.SSR) return null;
  return name === 'contract' ? import('~/three/contract') : import('~/three/scene');
}

/**
 * Whether the browser has WebGL2 at all, without making a context. Creating one to find out blocks the main thread until
 * the GPU process answers, and at hydration time that is a page that is busy painting: measured at about 1.2 s inside
 * the hydration commit, which delayed the whole page, not just the stack. The renderer makes the one real context; if
 * the GPU refuses it, `startScene` throws or returns null and the stack is withheld as `load-failed`.
 */
function hasWebGL2Api(): boolean {
  return typeof WebGL2RenderingContext === 'function';
}

/**
 * The marker for the scroll-driven paper stack. It renders the same empty, fixed, unclickable element on the server and
 * on the first client render; the canvas is added to it from an effect, and only when `whyNot3d` finds no reason not to.
 * `data-paper-stack` says where it is; with `withheld` there is no canvas and the page is the plain page.
 */
export function PaperStack({ scene = 'stack' }: { readonly scene?: SceneName }) {
  const { reduced, ready } = useMotion();
  const host = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<StackView>(PENDING);

  useEffect(() => {
    // The hydrating render assumes motion is on, so that it matches the server: deciding on that would fetch the scene
    // for a visitor who has turned motion off. Wait for the real values.
    if (!ready) return;
    let handle: SceneHandle | null = null;
    let working = false;
    let dead = false;
    let ticket = 0;

    const stop = () => {
      ticket += 1;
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
      // Ask for the chunk the moment the decision is made. Waiting for the browser to go idle looked tidy, but this page
      // never goes idle (the note bobs, strokes draw, sections reveal), so the request sat behind a two second timeout
      // and the stack arrived about a second after everything else.
      setView({ status: 'loading' });
      loadScene(scene).then(
        (scene) => {
          if (mine !== ticket || scene === null || host.current === null) return;
          working = false;
          let started: SceneHandle | null = null;
          try {
            started = scene.startScene(host.current, {
              onRunning: () => setView({ status: 'running' }),
              onIdle: () => setView({ status: 'idle' }),
              onLost: () => fail('context-lost'),
            });
          } catch {
            // The renderer throws when the browser has WebGL2 but the GPU refuses a context; the page stays plain.
            started = null;
          }
          if (started === null) fail('load-failed');
          else handle = started;
        },
        () => {
          if (mine === ticket) fail('load-failed');
        },
      );
    };

    const evaluate = () => {
      if (dead) return;
      const reason = whyNot3d(environmentFrom(reduced, hasWebGL2Api(), readNavigatorHints(window.navigator)));
      if (reason !== null) {
        stop();
        setView({ status: 'withheld', reason });
        return;
      }
      if (handle === null && !working) begin();
    };

    evaluate();
    return () => {
      stop();
    };
  }, [reduced, ready, scene]);

  // Only a stack that is on its way gets a box. A static, empty element costs the page nothing, so a withheld stack
  // leaves the page rendering exactly as it did: even an empty fixed layer shifts how shadow edges are rasterised.
  const live = view.status === 'loading' || view.status === 'running' || view.status === 'idle';
  return (
    <div
      ref={host}
      aria-hidden="true"
      data-paper-stack={view.status}
      data-scene={scene}
      data-paper-stack-reason={view.status === 'withheld' ? view.reason : undefined}
      className={live ? `${LIVE} ${scene === 'contract' ? OVER : BEHIND}` : undefined}
    />
  );
}
