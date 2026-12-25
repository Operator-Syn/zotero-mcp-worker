import { BOOST_MULTIPLIER, RATE_BURST, RATE_REFILL_PER_SECOND, USAGE_RENDER_WEIGHT } from '@zmcp/core';
import { MAX_ITEM_KEYS, toolCatalog, toolReadUnits } from '@zmcp/mcp-core';
import { describe, expect, it } from 'vitest';
import { hostedPacingNote } from '../src/pacing';

/**
 * What a client of the hosted service is told about the limits (issue #363) is the limits. The sentence is this
 * Worker's copy, not the MCP core's: the core knows nothing of burst, refill or boost, and a self-hosted server
 * gets none of it. The numbers are built from the constants the gate enforces, so a changed burst changes the
 * sentence; this file pins that they are the right constants and that the note reaches the catalogue through the
 * host. `gate.test.ts` pins the Worker paths that supply it.
 */

describe('the hosted pacing note', () => {
  const note = hostedPacingNote();

  it('states the burst, the refill, the boost, the batch bound and the render weight the gate enforces', () => {
    expect(note).toContain(`${RATE_BURST}-unit burst`);
    expect(note).toContain(`refills ${RATE_REFILL_PER_SECOND} a second`);
    expect(BOOST_MULTIPLIER).toBe(2);
    expect(note).toContain('doubles both');
    expect(note).toContain(`a page render costs ${USAGE_RENDER_WEIGHT}`);
    expect(note).toContain(`at most ${MAX_ITEM_KEYS} keys per call`);
    expect(note).toContain('one unit per key');
  });

  it('quotes the search prices the gate charges, from the same function', () => {
    expect(note).toContain(`a tag search up to ${toolReadUnits('zotero_search', { tag: 'x' })}`);
    expect(note).toContain(
      `${toolReadUnits('zotero_search', { hasNotes: true })} to ${toolReadUnits('zotero_search', {
        hasNotes: true,
        hasAnnotations: true,
        tag: 'x',
      })}`,
    );
  });

  it('is plain text a description can carry: one paragraph, no markup', () => {
    expect(note).not.toContain('\n');
    expect(note.length).toBeLessThan(900);
  });

  it('lands on exactly the tools whose cost it describes when a host supplies it', () => {
    const described = new Map(toolCatalog({ pacingNote: note }).map((tool) => [tool.name, tool.description]));
    for (const name of ['zotero_search', 'zotero_list_children', 'zotero_get_annotations']) {
      expect(described.get(name), name).toContain(note);
    }
    expect(described.get('zotero_get_item')).not.toContain(note);
    expect(toolCatalog({ pacingNote: note })).toHaveLength(20);
  });

  it('names the batch forms in the schemas, bounded by the same number', () => {
    const schema = (name: string) => {
      const tool = toolCatalog().find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error(`no tool ${name}`);
      return (tool.inputSchema as { properties: Record<string, { maxItems?: number }> }).properties;
    };
    expect(schema('zotero_list_children').itemKeys?.maxItems).toBe(MAX_ITEM_KEYS);
    expect(schema('zotero_get_annotations').attachmentKeys?.maxItems).toBe(MAX_ITEM_KEYS);
    expect(Object.keys(schema('zotero_search'))).toEqual(
      expect.arrayContaining(['start', 'hasNotes', 'hasAnnotations']),
    );
  });
});
