import type { ReactNode } from 'react';
import { useInView } from '~/hooks/useInView';

interface RevealProps {
  readonly children: ReactNode;
  readonly className?: string;
  /** Milliseconds to wait after the element enters view, to stagger a run of siblings. */
  readonly delay?: number;
}

/** Fades and lifts its content in each time it scrolls into view, and resets once it is off screen. With script off, the content is simply there. */
export function Reveal({ children, className, delay = 0 }: RevealProps) {
  const { ref, inView } = useInView<HTMLDivElement>();
  return (
    <div ref={ref} data-reveal data-inview={inView} className={className} style={{ '--reveal-delay': `${delay}ms` }}>
      {children}
    </div>
  );
}
