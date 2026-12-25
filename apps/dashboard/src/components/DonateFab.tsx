import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ConnectApi } from '~/lib/api';
import { DonateControl } from './DonateControl';

interface DonateFabProps {
  readonly api: ConnectApi;
}

/**
 * The doorway to a donation (issues #151, #156): a button fixed to the bottom right of the window that opens a small
 * panel holding `DonateControl`, which is unchanged. It used to be the last block inside the allowance drawer, where it
 * read as part of the page's body; a floating button is the one place a person can always find it.
 *
 * - It is portalled into `<body>`, for the reason `Cabinet` is: the sheet leans, and a transformed ancestor would make
 *   `fixed` mean fixed to the sheet. The connected view only exists on the client, never in the server render.
 * - It is not gated like the cabinet. A visitor with reduced motion, no WebGL or a small window still gets the button,
 *   because those are reasons to withhold a picture and none of them is a reason to withhold a way to donate.
 * - The panel is a non-modal dialog: it is always in the document (so `aria-controls` points at something) and `hidden`
 *   until the button is pressed, which keeps a half-typed amount across a close. Opening moves focus into it; the button,
 *   Escape and a click outside close it and put focus back on the button. The panel
 *   arrives with `--animate-sheet` (`.donate-panel` in app.css) and leaves at once, because it is `hidden` when shut.
 */
export function DonateFab({ api }: DonateFabProps) {
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const titleId = useId();

  // Focus goes into the panel when it opens. The panel itself takes it (the heading is read, then Tab reaches the field),
  // rather than the field, so a screen reader is told what it has landed in.
  useEffect(() => {
    if (open) panel.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    const onPress = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || host.current?.contains(target)) return;
      setOpen(false);
      // Focus goes back to the button unless the press landed on something that took it (a field elsewhere on the page):
      // taking it from there would be the page moving the cursor away from where the person just chose to be.
      const holder = document.activeElement;
      if (holder === null || holder === document.body || panel.current?.contains(holder) === true) {
        button.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onPress);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onPress);
    };
  }, [open]);

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div ref={host} className="donate-fab">
      <button
        ref={button}
        type="button"
        className="pen-button pen-button-small donate-fab-button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((was) => !was)}
      >
        Support Eisora
      </button>
      <div
        ref={panel}
        id={panelId}
        role="dialog"
        aria-labelledby={titleId}
        tabIndex={-1}
        hidden={!open}
        className="donate-panel"
      >
        <h2 id={titleId} className="sr-only">
          Make a donation
        </h2>
        <DonateControl api={api} topRule={false} />
      </div>
    </div>,
    document.body,
  );
}
