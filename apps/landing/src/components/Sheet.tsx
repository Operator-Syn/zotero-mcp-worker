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

/**
 * A sheet's resting angle, as a class. Tailwind finds a class only when its whole name is written out in source, so
 * each angle the page uses is listed here; CSP has no way to allow a style attribute without `'unsafe-inline'`.
 * An angle not listed leaves the sheet flat, so a new angle is added here with the sheet that uses it.
 */
const TILT_CLASS: Readonly<Record<string, string>> = {
  '-1.8': '[--tilt:-1.8deg]',
  '-1.4': '[--tilt:-1.4deg]',
  '-1': '[--tilt:-1deg]',
  '-0.9': '[--tilt:-0.9deg]',
  '-0.8': '[--tilt:-0.8deg]',
  '-0.6': '[--tilt:-0.6deg]',
  '-0.5': '[--tilt:-0.5deg]',
  '0.4': '[--tilt:0.4deg]',
  '0.8': '[--tilt:0.8deg]',
  '0.9': '[--tilt:0.9deg]',
  '1.6': '[--tilt:1.6deg]',
  '2.4': '[--tilt:2.4deg]',
};

/** The class carrying a sheet's resting angle; no class means the stylesheet's `0deg`. */
export function tiltClass(tilt: number): string {
  return TILT_CLASS[String(tilt)] ?? '';
}

/** One sheet of paper on the desk. */
export function Sheet({ children, className = '', tilt = 0, tone = 'new', tape = [], lean = 0 }: SheetProps) {
  const ref = useTilt<HTMLDivElement>(lean);
  return (
    <div ref={ref} className={`sheet ${lean > 0 ? 'tilt-3d' : ''} ${TONE_CLASS[tone]} ${tiltClass(tilt)} ${className}`}>
      {tape.map((corner) => (
        <span key={corner} aria-hidden="true" className={`tape ${CORNER_CLASS[corner]}`} />
      ))}
      {children}
    </div>
  );
}
