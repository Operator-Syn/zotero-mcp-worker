/**
 * What the hosted service tells its clients about its limits (issue #363).
 *
 * This is this Worker's copy, not the MCP core's: the limits are the tenant gate's, so the sentence belongs beside
 * the gate, and a self-hosted server, which has no burst and no boost, must not read it. It reaches a client through
 * `McpHost.pacingNote`, supplied on the tenant paths only; the deployment credential is not metered and gets none.
 *
 * Every number is built from the constant or the function that enforces it, so changing a limit changes what clients
 * are told and there is no second literal to forget. `tests/pacing-copy.test.ts` pins the result.
 */

import { BOOST_MULTIPLIER, RATE_BURST, RATE_REFILL_PER_SECOND, USAGE_RENDER_WEIGHT } from '@zmcp/core';
import { MAX_ITEM_KEYS, toolReadUnits } from '@zmcp/mcp-core';

/** The one paragraph: the bucket, the per-key charge, the render weight, and what a search can cost. */
export function hostedPacingNote(): string {
  const boost = BOOST_MULTIPLIER === 2 ? 'doubles both' : `multiplies both by ${BOOST_MULTIPLIER}`;
  const tagged = toolReadUnits('zotero_search', { tag: 'x' });
  const flaggedLow = toolReadUnits('zotero_search', { hasNotes: true });
  const flaggedHigh = toolReadUnits('zotero_search', { hasNotes: true, hasAnnotations: true, tag: 'x' });
  const item = toolReadUnits('zotero_get_item', { key: 'ABCD2345' });
  const updated = toolReadUnits('zotero_update_item', { items: [{ key: 'ABCD2345', fields: { title: 'T' } }] });
  return (
    `On the hosted service every call costs one unit per Zotero request it can make, charged in full up front, out of ` +
    `a ${RATE_BURST}-unit burst that refills ${RATE_REFILL_PER_SECOND} a second (a donor boost ${boost}). A call that ` +
    `names several keys costs one unit per key (annotations cost ${toolReadUnits('zotero_get_annotations', { attachmentKey: 'ABCD2345' })} each, single or batched), at most ${MAX_ITEM_KEYS} ` +
    `keys per call; a record with its children costs ${item}; a page render costs ${USAGE_RENDER_WEIGHT}; a plain search ` +
    `costs one unit, a tag search up to ${tagged}, and a hasNotes or hasAnnotations search ${flaggedLow} to ${flaggedHigh} ` +
    `depending on the filters; and a write costs its Zotero requests plus the read-back that verifies them (a one-item ` +
    `update without a version costs ${updated}).`
  );
}
