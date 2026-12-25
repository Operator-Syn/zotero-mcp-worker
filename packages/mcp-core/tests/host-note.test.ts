import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { McpCoreEnv, McpHost } from '../src/env';
import { handleMcpPost } from '../src/mcp';
import { toolCatalog } from '../src/tools';

/**
 * Pacing text is the host's, not the core's (issue #363). The core says what its tools do (batch forms, offsets,
 * filters) and nothing about any deployment's limits; a host that has limits supplies a sentence through
 * `McpHost.pacingNote` and the core puts it where a client reads it: the descriptions of the tools whose cost it
 * changes, and the server instructions, whichever way the client asks (`tools/list`, `server/discover`,
 * `initialize`). A host that supplies nothing gets none of it, which is every self-hosted server.
 */

const NOTE = 'PACING-SENTENCE-FROM-THE-HOST: a call costs one unit per key.';
const COSTED = ['zotero_search', 'zotero_list_children', 'zotero_get_annotations'];
/** Words that only a metered deployment has a reason to say. */
const HOSTED_WORDS = /burst|refill|donor|boost|read-equivalent|units? (of|per)|\b(360|720)\b/i;

const MODERN = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': MODERN };

async function post(
  message: Record<string, unknown>,
  host: McpHost | undefined,
  headers: Record<string, string> = {},
): Promise<{ result: Record<string, unknown> }> {
  const response = await handleMcpPost(
    new Request('https://example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(message),
    }),
    env as unknown as McpCoreEnv,
    undefined,
    host,
  );
  return (await response.json()) as { result: Record<string, unknown> };
}

const modern = (method: string) => ({ 'MCP-Protocol-Version': MODERN, 'Mcp-Method': method });

const legacyInitialize = (host?: McpHost) =>
  post(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    },
    host,
  );
const modernDiscover = (host?: McpHost) =>
  post({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: META } }, host, modern('server/discover'));
const listTools = (era: 'legacy' | 'modern', host?: McpHost) =>
  era === 'modern'
    ? post({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } }, host, modern('tools/list'))
    : post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, host);

type Listed = { name: string; description: string }[];

describe('a host that supplies no pacing note', () => {
  it('gets tool descriptions with no hosted limits in them', () => {
    for (const tool of toolCatalog()) {
      expect(tool.description, tool.name).not.toMatch(HOSTED_WORDS);
    }
  });

  it('gets no pacing text from tools/list, in either era', async () => {
    for (const era of ['legacy', 'modern'] as const) {
      const { result } = await listTools(era);
      for (const tool of result.tools as Listed)
        expect(tool.description, `${era} ${tool.name}`).not.toMatch(HOSTED_WORDS);
    }
  });

  it('gets no pacing text from initialize or server/discover', async () => {
    expect((await legacyInitialize()).result.instructions).not.toMatch(HOSTED_WORDS);
    expect((await modernDiscover()).result.instructions).not.toMatch(HOSTED_WORDS);
  });

  it('still hears about the batch forms, the offset and the filters, which are what the tools do', async () => {
    const { instructions } = (await legacyInitialize()).result as { instructions: string };
    expect(instructions).toContain('itemKeys');
    expect(instructions).toContain('attachmentKeys');
    expect(instructions).toContain('start');
    expect(instructions).toContain('hasAnnotations');
  });

  it('treats an empty or blank note as none', async () => {
    for (const pacingNote of ['', '   \n']) {
      const { result } = await legacyInitialize({ pacingNote });
      expect(result.instructions).toBe((await legacyInitialize()).result.instructions);
      expect(toolCatalog({ pacingNote })).toEqual(toolCatalog());
    }
  });
});

describe('a host that supplies a pacing note', () => {
  const host: McpHost = { pacingNote: NOTE };

  it('has it appended once to each tool whose cost it changes, and to no other', () => {
    for (const tool of toolCatalog(host)) {
      const count = tool.description.split(NOTE).length - 1;
      expect(count, tool.name).toBe(COSTED.includes(tool.name) ? 1 : 0);
    }
  });

  it('keeps the core description intact before the note', () => {
    const plain = new Map(toolCatalog().map((tool) => [tool.name, tool.description]));
    for (const tool of toolCatalog(host)) {
      if (COSTED.includes(tool.name)) expect(tool.description).toBe(`${plain.get(tool.name)} ${NOTE}`);
    }
  });

  it('reaches tools/list in both eras', async () => {
    for (const era of ['legacy', 'modern'] as const) {
      const { result } = await listTools(era, host);
      const withNote = (result.tools as Listed).filter((tool) => tool.description.includes(NOTE)).map((t) => t.name);
      expect(withNote.sort(), era).toEqual([...COSTED].sort());
    }
  });

  it('reaches the server instructions through initialize and server/discover', async () => {
    expect((await legacyInitialize(host)).result.instructions).toContain(NOTE);
    expect((await modernDiscover(host)).result.instructions).toContain(NOTE);
  });

  it('changes nothing for the next caller: one host does not colour another', async () => {
    await listTools('legacy', host);
    const { result } = await listTools('legacy');
    for (const tool of result.tools as Listed) expect(tool.description).not.toContain(NOTE);
    expect((await legacyInitialize()).result.instructions).not.toContain(NOTE);
  });

  it('bounds what a host may add, so a runaway note cannot swamp a description', () => {
    const long = 'x'.repeat(5000);
    const search = toolCatalog({ pacingNote: long }).find((tool) => tool.name === 'zotero_search');
    const plain = toolCatalog().find((tool) => tool.name === 'zotero_search');
    expect((search?.description.length ?? 0) - (plain?.description.length ?? 0)).toBeLessThanOrEqual(1100);
  });

  it('does not touch the tool schemas or annotations', () => {
    const strip = (list: ReturnType<typeof toolCatalog>) => list.map(({ description: _description, ...rest }) => rest);
    expect(strip(toolCatalog(host))).toEqual(strip(toolCatalog()));
  });
});
