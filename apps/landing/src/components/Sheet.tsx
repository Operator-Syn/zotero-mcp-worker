import type { ReactNode } from 'react';
import { useTilt } from '~/hooks/useTilt';

type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
type Tone = 'new' | 'old' | 'ruled';

interface SheetProps {
  readonly children?: ReactNode;
  readonly className?: string;
  /** Resting angle in degrees. */
  readonly tilt?: number;
  readonly tone?: Tone;
  /** Corners held down with tape. */
  readonly tape?: readonly Corner[];
  /** Lean toward a mouse pointer, up to this many degrees. Leave out for a sheet that stays put. */
  readonly lean?: number;
}

const CORNER_CLASS: Readonly<Record<Corner, string>> = {
  'top-left': '-left-6 -top-2 [--tape-tilt:-38deg]',
  'top-right': '-right-6 -top-2 [--tape-tilt:38deg]',
  'bottom-left': '-bottom-2 -left-6 [--tape-tilt:38deg]',
  'bottom-right': '-bottom-2 -right-6 [--tape-tilt:-38deg]',
};

const TONE_CLASS: Readonly<Record<Tone, string>> = {
  new: '',
  old: 'sheet-old',
  ruled: 'sheet-ruled',
};

/** One sheet of paper on the desk. */
export function Sheet({ children, className = '', tilt = 0, tone = 'new', tape = [], lean = 0 }: SheetProps) {
  const ref = useTilt<HTMLDivElement>(lean);
  return (
    <div
      ref={ref}
      className={`sheet ${lean > 0 ? 'tilt-3d' : ''} ${TONE_CLASS[tone]} ${className}`}
      style={{ '--tilt': `${tilt}deg` }}
    >
      {tape.map((corner) => (
        <span key={corner} aria-hidden="true" className={`tape ${CORNER_CLASS[corner]}`} />
      ))}
      {children}
    </div>
  );
}
