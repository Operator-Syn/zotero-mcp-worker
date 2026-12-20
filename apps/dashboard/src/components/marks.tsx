/** A pen stroke under a heading. Decorative, so it is hidden from assistive tech. Static: this page does not draw on scroll. */
export function SquiggleMark({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 220 16"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={3.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M2 9 C 20 2, 30 15, 50 9 S 82 2, 102 9 S 134 15, 154 9 S 186 2, 218 9" />
    </svg>
  );
}

/** A reviewer's tick, in blue pen: this is allowed. */
export function TickMark({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 44 44"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={4}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M5 24 L 17 36 L 39 7" />
    </svg>
  );
}

/** A short dash: this is not allowed. */
export function DashMark({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 44 44"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={4}
      strokeLinecap="round"
      className={className}
    >
      <path d="M9 22 H 35" />
    </svg>
  );
}
