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

/** A stagger step as a class; the page uses these delays and no others, and an unlisted one plays without a delay. */
const DELAY_CLASS: Readonly<Record<number, string>> = {
  60: '[--reveal-delay:60ms]',
  70: '[--reveal-delay:70ms]',
  80: '[--reveal-delay:80ms]',
  120: '[--reveal-delay:120ms]',
  140: '[--reveal-delay:140ms]',
};

/** Springs in each time it scrolls into view, and resets once it is off screen. With script off, the content is simply there. */
export function Reveal({ children, className, delay = 0, from = 'below' }: RevealProps) {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <div
      ref={ref}
      data-reveal={from}
      data-inview={inView}
      className={`${DELAY_CLASS[delay] ?? ''} ${className ?? ''}`.trim()}
    >
      {children}
    </div>
  );
}
