import type { ReactNode } from 'react';

type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

interface SheetProps {
  readonly children?: ReactNode;
  /** Classes, including the resting angle as `[--tilt:-0.5deg]`; an inline `style` would need `'unsafe-inline'`. */
  readonly className?: string;
  /** Corners held down with tape. */
  readonly tape?: readonly Corner[];
}

const CORNER_CLASS: Readonly<Record<Corner, string>> = {
  'top-left': '-left-6 -top-2 [--tape-tilt:-38deg]',
  'top-right': '-right-6 -top-2 [--tape-tilt:38deg]',
  'bottom-left': '-bottom-2 -left-6 [--tape-tilt:38deg]',
  'bottom-right': '-bottom-2 -right-6 [--tape-tilt:-38deg]',
};

/** One ruled sheet of paper on the desk. It does not lean toward the pointer: a form must hold still while it is typed into. */
export function Sheet({ children, className = '', tape = [] }: SheetProps) {
  return (
    <div className={`sheet sheet-ruled ${className}`}>
      {tape.map((corner) => (
        <span key={corner} aria-hidden="true" className={`tape ${CORNER_CLASS[corner]}`} />
      ))}
      {children}
    </div>
  );
}
