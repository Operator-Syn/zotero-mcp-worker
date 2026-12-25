import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpCoreEnv } from '../src/env';
import { findTool } from '../src/tools';
import { clearLibraryCache } from '../src/zotero';

/**
 * zotero_fulltext hands a model an indexed paper in windows. Without `offset`
 * an 84k-character article is readable only at the front, which is exactly what
 * this fixes, so the chaining and the refusal both need to hold.
 *
 * The fixture is deliberately not periodic: a repeating body makes "this text
 * only occurs after the offset" impossible to assert.
 */

const ATTACHMENT = 'CTZ6FZ8W';
const HEAD = 'a'.repeat(1500);
const MIDDLE = 'BACKHALF';
const TAIL = 'b'.repeat(400);
const CONTENT = `${HEAD}${MIDDLE}${TAIL}`;

function stubFulltext(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith('/fulltext')) {
        return Response.json({ content: CONTENT, indexedPages: 16, totalPages: 16 });
      }
      return Response.json({
        key: ATTACHMENT,
        version: 1,
        data: { key: ATTACHMENT, itemType: 'attachment', linkMode: 'imported_file' },
      });
    }),
  );
}

function tool(name: string) {
  const found = findTool(name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

async function read(args: Record<string, unknown>): Promise<string> {
  const answer = await tool('zotero_fulltext').run(env as unknown as McpCoreEnv, args);
  if (typeof answer !== 'string') throw new Error('fulltext must answer with text');
  return answer;
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the tool to reject, but it resolved');
}

beforeEach(() => {
  clearLibraryCache();
  stubFulltext();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('zotero_fulltext windows', () => {
  it('states how much exists and the offset that continues a truncated answer', async () => {
    const text = await read({ itemKey: ATTACHMENT, maxChars: 500 });

    expect(text).toContain(`Characters available: ${CONTENT.length}`);
    expect(text).toContain('Returning 500 characters');
    expect(text).toContain('call again with offset: 500');
    expect(text).toContain(HEAD.slice(0, 500));
  });

  it('reads from the given offset, so the back half of a paper is reachable', async () => {
    const text = await read({ itemKey: ATTACHMENT, maxChars: 500, offset: 1500 });

    expect(text).toContain('Reading from character 1500');
    expect(text).toContain(MIDDLE);
    expect(text).toContain(TAIL);
    // Nothing from before the offset leaks into this window.
    expect(text).not.toContain(HEAD);
    // The tail fits, so there is nothing to chain to.
    expect(text).not.toContain('call again with offset');
  });

  it('refuses an offset past the end instead of returning an empty success', async () => {
    const message = await rejection(read({ itemKey: ATTACHMENT, offset: 99999 }));

    expect(message).toContain('is past the end');
    expect(message).toContain(`${CONTENT.length} indexed characters`);
  });

  it('does not claim truncation when the whole text fits', async () => {
    const text = await read({ itemKey: ATTACHMENT, maxChars: 40000 });

    expect(text).toContain(`Characters available: ${CONTENT.length}`);
    expect(text).not.toContain('Returning');
    expect(text).not.toContain('truncated');
  });

  it('returns the entire document when no window is asked for', async () => {
    const text = await read({ itemKey: ATTACHMENT });

    // No maxChars means everything, not a default-sized slice: a caller asking
    // for a paper should get a paper.
    expect(text).toContain(MIDDLE);
    expect(text).toContain(TAIL);
    expect(text).not.toContain('truncated');
    expect(text).not.toContain('Returning');
  });
});
