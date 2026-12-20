import { type RefObject, useEffect, useRef, useState } from 'react';
import { watchInView } from '~/lib/watchInView';

export interface InViewOptions {
  readonly rootMargin?: string;
  readonly threshold?: number;
}

export interface InView<T extends Element> {
  readonly ref: RefObject<T | null>;
  readonly inView: boolean;
}

/**
 * True while the element is on screen, false once it has fully left. It is not sticky on purpose: whatever is tied
 * to the flag plays again every time the reader scrolls back to it. See `watchInView` for how the edges are chosen.
 */
export function useInView<T extends Element>(options: InViewOptions = {}): InView<T> {
  const { rootMargin = '0px 0px -10% 0px', threshold = 0.12 } = options;
  const ref = useRef<T>(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (node === null) return undefined;
    return watchInView(node, { rootMargin, threshold }, setInView);
  }, [rootMargin, threshold]);

  return { ref, inView };
}
