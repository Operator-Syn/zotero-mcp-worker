export interface WatchOptions {
  /** Shrinks the viewport for the entering test, so an element starts a little after it first peeks in. */
  readonly rootMargin: string;
  /** How much of the element has to show before it counts as entered. */
  readonly threshold: number;
}

/**
 * Report an element as in view when it enters, and as out of view only once it has left the viewport completely.
 *
 * Two observers, because one cannot do both jobs. Entering uses the shrunk viewport and the threshold, so a reveal
 * starts when the reader can see it. Leaving uses the whole viewport and no threshold, so the element resets while it
 * is off screen: nothing un-draws in front of the reader, and a reader hovering at the edge cannot make it flicker.
 * Scroll back and the same element enters again, which replays whatever the caller ties to the flag.
 *
 * Returns the function that stops both observers.
 */
export function watchInView(node: Element, options: WatchOptions, onChange: (inView: boolean) => void): () => void {
  const entering = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) if (entry.isIntersecting) onChange(true);
    },
    { rootMargin: options.rootMargin, threshold: options.threshold },
  );
  const leaving = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) if (!entry.isIntersecting) onChange(false);
    },
    { threshold: 0 },
  );
  entering.observe(node);
  leaving.observe(node);
  return () => {
    entering.disconnect();
    leaving.disconnect();
  };
}
