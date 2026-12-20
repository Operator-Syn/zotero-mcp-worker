import type { ReactNode } from 'react';
import { useInView } from '~/hooks/useInView';

type From = 'below' | 'left' | 'right';

interface RevealProps {
  readonly children: ReactNode;
  readonly className?: string;
  /** Milliseconds to wait after the element enters view, to stagger a run of siblings. */
  readonly delay?: number;
  /** Where it comes in from. Alternating left and right down a page keeps the eye moving. */
  readonly from?: From;
}

/** Springs in each time it scrolls into view, and resets once it is off screen. With script off, the content is simply there. */
export function Reveal({ children, className, delay = 0, from = 'below' }: RevealProps) {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <div
      ref={ref}
      data-reveal={from}
      data-inview={inView}
      className={className}
      style={{ '--reveal-delay': `${delay}ms` }}
    >
      {children}
    </div>
  );
}
