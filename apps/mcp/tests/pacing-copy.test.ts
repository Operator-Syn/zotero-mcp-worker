import { env, SELF } from 'cloudflare:test';
import { BOOST_MULTIPLIER, RATE_BURST, RATE_REFILL_PER_SECOND, USAGE_RENDER_WEIGHT } from '@zmcp/core';
import { HOSTED_PACING_NOTE, MAX_ITEM_KEYS, toolCatalog } from '@zmcp/mcp-core';
import { describe, expect, it } from 'vitest';

/**
 * What a client is told about the limits (issue #363) is the limits. The numbers are written once in `@zmcp/core`
 * and once, as a sentence, in the MCP core, which may not import them; this file is the only thing keeping the two
 * from drifting, so a changed burst fails here instead of shipping a description that promises the old one.
 */

const TOKEN = (env as unknown as { MCP_AUTH_TOKEN: string }).MCP_AUTH_TOKEN;

async function instructions(): Promise<string> {
  const response = await SELF.fetch('https://example.com/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    }),
  });
  const body = (await response.json()) as { result: { instructions: string } };
  return body.result.instructions;
}

describe('the pacing sentence', () => {
  it('states the burst, the refill, the boost and the render weight the gate enforces', () => {
    expect(HOSTED_PACING_NOTE).toContain(`${RATE_BURST}-unit burst`);
    expect(HOSTED_PACING_NOTE).toContain(`refills ${RATE_REFILL_PER_SECOND} a second`);
    expect(HOSTED_PACING_NOTE).toContain(`doubles both`);
    expect(BOOST_MULTIPLIER).toBe(2);
    expect(HOSTED_PACING_NOTE).toContain(`a page render costs ${USAGE_RENDER_WEIGHT}`);
    expect(HOSTED_PACING_NOTE).toContain(`at most ${MAX_ITEM_KEYS} keys per call`);
  });

  it('is in the description of every tool that batches keys or can fetch many pages', () => {
    const described = new Map(toolCatalog().map((tool) => [tool.name, tool.description]));
    for (const name of ['zotero_search', 'zotero_list_children', 'zotero_get_annotations']) {
      expect(described.get(name), name).toContain(HOSTED_PACING_NOTE);
    }
  });

  it('names the batch forms in the schemas, bounded by the same number', () => {
    const catalogue = toolCatalog();
    const schema = (name: string) => {
      const tool = catalogue.find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error(`no tool ${name}`);
      return (tool.inputSchema as { properties: Record<string, { maxItems?: number }> }).properties;
    };
    expect(schema('zotero_list_children').itemKeys?.maxItems).toBe(MAX_ITEM_KEYS);
    expect(schema('zotero_get_annotations').attachmentKeys?.maxItems).toBe(MAX_ITEM_KEYS);
    expect(Object.keys(schema('zotero_search'))).toEqual(
      expect.arrayContaining(['start', 'hasNotes', 'hasAnnotations']),
    );
  });

  it('is in the server instructions an initialize returns, with the batch forms and the offset', async () => {
    const text = await instructions();
    expect(text).toContain(HOSTED_PACING_NOTE);
    expect(text).toContain('itemKeys');
    expect(text).toContain('attachmentKeys');
    expect(text).toContain('start');
  });

  it('keeps the catalogue at twenty', () => {
    expect(toolCatalog()).toHaveLength(20);
  });
});
