import { type RefObject, useEffect, useRef } from 'react';
import { leanToward } from '~/lib/tilt';
import { usePrefersReducedMotion } from './usePrefersReducedMotion';

/**
 * Lean the element toward a mouse pointer, a few degrees, and let it spring back on leave. Mouse only: a finger drag
 * is a scroll, and tilting under it would fight the page. Does nothing under reduced motion, and holds flat while a
 * field inside the element has focus, so typing is never chasing a moving line.
 */
export function useTilt<T extends HTMLElement>(max: number): RefObject<T | null> {
  const ref = useRef<T>(null);
  const reduced = usePrefersReducedMotion();

  useEffect(() => {
    const node = ref.current;
    if (node === null || reduced || max <= 0) return undefined;
    let frame = 0;

    const set = (rx: number, ry: number, tilting: boolean) => {
      node.style.setProperty('--rx', `${rx.toFixed(2)}deg`);
      node.style.setProperty('--ry', `${ry.toFixed(2)}deg`);
      node.dataset.tilting = String(tilting);
    };
    const typing = () => {
      const active = document.activeElement;
      return active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
        ? node.contains(active)
        : false;
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || typing()) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const { rx, ry } = leanToward(node.getBoundingClientRect(), event.clientX, event.clientY, max);
        set(rx, ry, true);
      });
    };
    const onLeave = () => {
      cancelAnimationFrame(frame);
      set(0, 0, false);
    };

    node.addEventListener('pointermove', onMove);
    node.addEventListener('pointerleave', onLeave);
    return () => {
      cancelAnimationFrame(frame);
      node.removeEventListener('pointermove', onMove);
      node.removeEventListener('pointerleave', onLeave);
    };
  }, [max, reduced]);

  return ref;
}
