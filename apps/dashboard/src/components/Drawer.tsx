import type { ReactNode } from 'react';

interface DrawerProps {
  /** Names the drawer: its element is `drawer-<id>` and its heading `<id>-title`, which the panel's region is labelled by. */
  readonly id: string;
  /** The handwritten name on the folder tab. */
  readonly title: string;
  /**
   * The answer a person came for, readable with the drawer shut: "38% used, resets in 3h", "2 of 5 tokens". A drawer
   * that hides its one number behind a click is a worse page than the long column it replaced.
   */
  readonly summary: ReactNode;
  /** The drawer's name on its card in the cabinet beside the page: "allowance". At most ten characters. */
  readonly label?: string;
  /** The few characters under it on the card: "38%", "2 / 5". Shorter than the summary. */
  readonly tag?: string;
  /** How many things the drawer holds, shown as that many flags on its cabinet drawer when it is out (at most six). */
  readonly folders?: number;
  /**
   * A short chip shown beside the shut drawer's answer, for a fact that changes what the answer means: "2×" while a
   * donation has doubled the allowance. Given `boosted` too, a reader who cannot see the chip is told what it means, and
   * the drawer carries `data-boost`, which is how the cabinet knows to stand a wax seal on it.
   */
  readonly badge?: string | undefined;
  readonly boosted?: boolean;
  /** Open on the first render only. After that the person's own click decides; the page never reopens a drawer. */
  readonly defaultOpen?: boolean;
  /** Told when the person opens or closes it, so a panel can forget something it should not keep in a closed drawer. */
  readonly onToggle?: (open: boolean) => void;
  readonly children: ReactNode;
}

/**
 * One drawer of the filing cabinet: a native `<details>`, so it opens and closes with the keyboard, is announced by a
 * screen reader and still works in a browser that never ran the script. The tab is the `<summary>`, with the heading
 * inside it, which HTML allows and which keeps every panel findable by its name.
 */
export function Drawer({
  id,
  title,
  summary,
  label,
  tag,
  folders,
  badge,
  boosted = false,
  defaultOpen = false,
  onToggle,
  children,
}: DrawerProps) {
  return (
    <details
      id={`drawer-${id}`}
      className="drawer"
      data-label={label}
      data-tag={tag}
      data-folders={folders}
      data-boost={boosted ? 'true' : undefined}
      open={defaultOpen}
      onToggle={(event) => onToggle?.(event.currentTarget.open)}
    >
      <summary className="drawer-tab">
        <h2 id={`${id}-title`} className="drawer-title">
          {title}
        </h2>
        <span className="drawer-summary">
          {summary}
          {badge === undefined ? null : (
            <span className="drawer-badge">
              <span aria-hidden="true">{badge}</span>
              {boosted ? <span className="sr-only">, doubled by a donation</span> : null}
            </span>
          )}
        </span>
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          focusable="false"
          fill="none"
          stroke="currentColor"
          strokeWidth={3}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="drawer-caret"
        >
          <path d="M8 4 L 17 12 L 8 20" />
        </svg>
      </summary>
      <div className="drawer-body">{children}</div>
    </details>
  );
}
