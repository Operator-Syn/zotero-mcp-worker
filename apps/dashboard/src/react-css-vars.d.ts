import 'react';

declare module 'react' {
  /** Lets a style prop carry CSS custom properties (`--tilt`, `--reveal-delay`) without a cast. */
  interface CSSProperties {
    [property: `--${string}`]: string | number | undefined;
  }
}
