import type { ReactNode } from 'react';
import { useInView } from '~/hooks/useInView';

interface DoodleProps {
  readonly viewBox: string;
  readonly className?: string | undefined;
  /** Milliseconds after the mark scrolls into view before the pen starts. */
  readonly delay?: number | undefined;
  readonly strokeWidth?: number | undefined;
  /** Fill the box it is given instead of keeping its aspect ratio, to ring a word of any length. */
  readonly stretch?: boolean | undefined;
  readonly children: ReactNode;
}

/** The pen's start delay as a class; the page uses these and no others, and an unlisted one starts at once. */
const DRAW_DELAY_CLASS: Readonly<Record<number, string>> = {
  110: '[--draw-delay:110ms]',
  120: '[--draw-delay:120ms]',
  160: '[--draw-delay:160ms]',
  220: '[--draw-delay:220ms]',
  240: '[--draw-delay:240ms]',
  250: '[--draw-delay:250ms]',
  350: '[--draw-delay:350ms]',
  360: '[--draw-delay:360ms]',
  450: '[--draw-delay:450ms]',
  650: '[--draw-delay:650ms]',
  800: '[--draw-delay:800ms]',
};

/** A pen stroke that draws itself each time it scrolls into view. Decorative, so it is hidden from assistive tech. */
function Doodle({ viewBox, className, delay = 0, strokeWidth = 3.2, stretch = false, children }: DoodleProps) {
  const { ref, inView } = useInView<SVGSVGElement>({ threshold: 0.25 });
  return (
    <svg
      ref={ref}
      viewBox={viewBox}
      preserveAspectRatio={stretch ? 'none' : 'xMidYMid meet'}
      data-draw
      data-inview={inView}
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${DRAW_DELAY_CLASS[delay] ?? ''} ${className ?? ''}`.trim()}
    >
      {children}
    </svg>
  );
}

interface MarkProps {
  readonly className?: string | undefined;
  readonly delay?: number | undefined;
  readonly stretch?: boolean | undefined;
}

/** A loose loop that rings a word, overshooting where it started, as a reviewer does. */
export function CircleMark({ className, delay, stretch }: MarkProps) {
  return (
    <Doodle viewBox="0 0 220 80" className={className} delay={delay} strokeWidth={3.4} stretch={stretch}>
      <path
        pathLength={1}
        d="M24 44 C 10 18, 110 4, 188 18 C 222 28, 204 66, 112 70 C 40 74, 6 56, 16 32 C 24 14, 82 8, 132 10"
      />
    </Doodle>
  );
}

export function ArrowMark({ className, delay }: MarkProps) {
  return (
    <Doodle viewBox="0 0 130 70" className={className} delay={delay}>
      <path pathLength={1} d="M122 10 C 78 4, 26 20, 16 52" />
      <path pathLength={1} d="M16 52 L 8 36 M16 52 L 32 44" />
    </Doodle>
  );
}

export function SquiggleMark({ className, delay }: MarkProps) {
  return (
    <Doodle viewBox="0 0 220 16" className={className} delay={delay}>
      <path pathLength={1} d="M2 9 C 20 2, 30 15, 50 9 S 82 2, 102 9 S 134 15, 154 9 S 186 2, 218 9" />
    </Doodle>
  );
}

export function TickMark({ className, delay }: MarkProps) {
  return (
    <Doodle viewBox="0 0 44 44" className={className} delay={delay} strokeWidth={4}>
      <path pathLength={1} d="M5 24 L 17 36 L 39 7" />
    </Doodle>
  );
}

/** The proofreader's mark for "take this out": a line through the word. */
export function StrikeMark({ className, delay }: MarkProps) {
  return (
    <Doodle viewBox="0 0 120 30" className={className} delay={delay}>
      <path pathLength={1} d="M4 18 C 34 10, 74 24, 116 12" />
    </Doodle>
  );
}

/** "Stet": let it stand. A run of dots under the word cancels the correction. */
export function StetMark({ className, delay }: MarkProps) {
  return (
    <Doodle viewBox="0 0 120 20" className={className} delay={delay} strokeWidth={4}>
      {[6, 24, 42, 60, 78, 96].map((x) => (
        <path key={x} pathLength={1} d={`M${x} 10 h5`} />
      ))}
    </Doodle>
  );
}

/** The looped tail of a "dele": delete for good. */
export function DeleMark({ className, delay }: MarkProps) {
  return (
    <Doodle viewBox="0 0 90 44" className={className} delay={delay}>
      <path pathLength={1} d="M6 30 C 4 8, 30 6, 28 26 C 27 38, 10 38, 14 26 C 18 14, 60 20, 84 8" />
    </Doodle>
  );
}

export function CaretMark({ className, delay }: MarkProps) {
  return (
    <Doodle viewBox="0 0 44 44" className={className} delay={delay}>
      <path pathLength={1} d="M5 36 L 18 14 L 31 36" />
      <path pathLength={1} d="M30 8 v12 M24 14 h12" />
    </Doodle>
  );
}

export function SpiralMark({ className, delay }: MarkProps) {
  return (
    <Doodle viewBox="0 0 70 70" className={className} delay={delay} strokeWidth={2.6}>
      <path
        pathLength={1}
        d="M35 36 C 35 30, 42 30, 42 36 C 42 46, 26 46, 26 34 C 26 20, 50 20, 50 36 C 50 56, 18 58, 16 32 C 14 8, 60 6, 60 38"
      />
    </Doodle>
  );
}

export function BurstMark({ className, delay }: MarkProps) {
  return (
    <Doodle viewBox="0 0 60 60" className={className} delay={delay} strokeWidth={3}>
      <path pathLength={1} d="M30 6 V 54" />
      <path pathLength={1} d="M8 18 L 52 42" />
      <path pathLength={1} d="M52 18 L 8 42" />
    </Doodle>
  );
}

/** A steel paper clip: a still object on the desk, so it does not draw itself. */
export function PaperClip({ className }: { readonly className?: string }) {
  return (
    <svg viewBox="0 0 40 110" aria-hidden="true" focusable="false" className={className}>
      <path
        d="M28 18 V 80 C 28 98, 8 98, 8 80 V 24 C 8 6, 32 6, 32 24 V 74"
        fill="none"
        stroke="#8c8f96"
        strokeWidth="3.4"
        strokeLinecap="round"
      />
      <path
        d="M28 18 V 80 C 28 98, 8 98, 8 80 V 24"
        fill="none"
        stroke="#d7d9de"
        strokeWidth="1"
        strokeLinecap="round"
        transform="translate(-0.8 -0.8)"
      />
    </svg>
  );
}

/** The ring a mug leaves behind. */
export function CoffeeRing({ className }: { readonly className?: string }) {
  return (
    <svg viewBox="0 0 200 200" aria-hidden="true" focusable="false" className={className}>
      <path
        d="M100 14 C 150 12, 188 52, 186 102 C 184 152, 146 188, 98 186 C 48 184, 14 148, 16 100 C 18 54, 52 16, 100 14"
        fill="none"
        stroke="#7a4b1c"
        strokeWidth="7"
        strokeLinecap="round"
        opacity="0.3"
      />
      <path
        d="M100 26 C 142 26, 174 58, 174 100 C 174 142, 142 174, 100 174"
        fill="none"
        stroke="#7a4b1c"
        strokeWidth="2.5"
        strokeLinecap="round"
        opacity="0.35"
      />
    </svg>
  );
}
