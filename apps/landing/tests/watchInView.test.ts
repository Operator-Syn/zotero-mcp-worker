import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchInView } from '~/lib/watchInView';

interface FakeInit {
  readonly rootMargin?: string;
  readonly threshold?: number;
}

/** A hand-driven IntersectionObserver: the test decides what each observer reports and when. */
class FakeObserver {
  static all: FakeObserver[] = [];
  disconnected = false;
  constructor(
    private readonly callback: (entries: { isIntersecting: boolean }[]) => void,
    readonly init: FakeInit,
  ) {
    FakeObserver.all.push(this);
  }
  observe(): void {}
  disconnect(): void {
    this.disconnected = true;
  }
  report(isIntersecting: boolean): void {
    this.callback([{ isIntersecting }]);
  }
}

const OPTIONS = { rootMargin: '0px 0px -10% 0px', threshold: 0.12 };
/** The observer that gets the shrunk viewport is the entering one; the other has threshold 0 and no margin. */
function observers() {
  const [first, second] = FakeObserver.all;
  if (first === undefined || second === undefined) throw new Error('expected two observers');
  const [entering, leaving] = first.init.rootMargin === undefined ? [second, first] : [first, second];
  return { entering, leaving };
}

describe('watchInView', () => {
  let node: Element;

  beforeEach(() => {
    FakeObserver.all = [];
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    // The suite runs in plain node, which has no DOM; a stub constructor gives the watcher something typed to observe.
    vi.stubGlobal('Element', class {});
    node = new Element();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reports in view on entering and out of view only after fully leaving', () => {
    const seen: boolean[] = [];
    watchInView(node, OPTIONS, (value) => seen.push(value));
    const { entering, leaving } = observers();

    entering.report(true);
    expect(seen).toEqual([true]);

    // Partly scrolled off: the entering observer keeps reporting an intersection, the leaving one stays silent.
    entering.report(true);
    leaving.report(true);
    expect(seen.at(-1)).toBe(true);

    leaving.report(false);
    expect(seen.at(-1)).toBe(false);
  });

  it('plays again when the element comes back, as often as the reader scrolls past', () => {
    const seen: boolean[] = [];
    watchInView(node, OPTIONS, (value) => seen.push(value));
    const { entering, leaving } = observers();

    for (let pass = 0; pass < 3; pass += 1) {
      entering.report(true);
      leaving.report(false);
    }
    expect(seen).toEqual([true, false, true, false, true, false]);
  });

  it('ignores the entering observer reporting that the element is not intersecting', () => {
    const seen: boolean[] = [];
    watchInView(node, OPTIONS, (value) => seen.push(value));
    observers().entering.report(false);
    expect(seen).toEqual([]);
  });

  it('enters on the shrunk viewport and the threshold, and leaves on the whole viewport with none', () => {
    watchInView(node, OPTIONS, () => {});
    const { entering, leaving } = observers();
    expect(entering.init).toEqual({ rootMargin: '0px 0px -10% 0px', threshold: 0.12 });
    expect(leaving.init).toEqual({ threshold: 0 });
  });

  it('stops both observers when told to', () => {
    const stop = watchInView(node, OPTIONS, () => {});
    stop();
    expect(FakeObserver.all.map((observer) => observer.disconnected)).toEqual([true, true]);
  });
});
