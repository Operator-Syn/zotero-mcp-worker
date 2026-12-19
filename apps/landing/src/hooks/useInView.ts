import { type RefObject, useEffect, useRef, useState } from 'react';

export interface InViewOptions {
  readonly rootMargin?: string;
  readonly threshold?: number;
  /** Stay true once seen. Defaults to true: a page that un-draws itself behind you is noise. */
  readonly once?: boolean;
}

export interface InView<T extends Element> {
  readonly ref: RefObject<T | null>;
  readonly inView: boolean;
}

export function useInView<T extends Element>(options: InViewOptions = {}): InView<T> {
  const { rootMargin = '0px 0px -10% 0px', threshold = 0.12, once = true } = options;
  const ref = useRef<T>(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (node === null) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setInView(true);
            if (once) observer.disconnect();
          } else if (!once) {
            setInView(false);
          }
        }
      },
      { rootMargin, threshold },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [rootMargin, threshold, once]);

  return { ref, inView };
}
