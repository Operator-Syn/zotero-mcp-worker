/**
 * With script off nothing ever marks a reveal as in view, and reveals start hidden in CSS, so the root document
 * lifts every property the hidden state sets. `tests/motion.test.ts` derives that list from app.css, so a property
 * added to the hidden state without being listed here fails the suite instead of leaving content stuck on a no-JS visit.
 */
export const NO_SCRIPT_CSS =
  '[data-reveal]{opacity:1;translate:none;rotate:none;scale:none}[data-draw] path,[data-draw] ellipse,[data-draw] line,[data-draw] polyline{stroke-dashoffset:0}';
