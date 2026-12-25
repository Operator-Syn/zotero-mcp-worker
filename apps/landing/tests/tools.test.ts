import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TOOLS, toolsWithAccess } from '~/content/tools';

const WORKER_TOOLS = fileURLToPath(new URL('../../../packages/mcp-core/src/tools.ts', import.meta.url));

function toolNamesDeclaredByTheWorker(): string[] {
  const source = readFileSync(WORKER_TOOLS, 'utf8');
  return [...new Set(source.match(/zotero_[a-z_]+/g) ?? [])].sort();
}

describe('the tool catalogue on the page', () => {
  it('names exactly the tools the Worker declares', () => {
    expect(TOOLS.map((tool) => tool.name).sort()).toEqual(toolNamesDeclaredByTheWorker());
  });

  it('is twelve read tools and eight write tools', () => {
    expect(toolsWithAccess('read')).toHaveLength(12);
    expect(toolsWithAccess('write')).toHaveLength(8);
  });

  it('lists each tool once', () => {
    const names = TOOLS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('marks the two permanent deletes and the two recoverable moves, and nothing else', () => {
    const permanent = TOOLS.filter((tool) => 'reversibility' in tool && tool.reversibility === 'permanent').map(
      (tool) => tool.name,
    );
    const recoverable = TOOLS.filter((tool) => 'reversibility' in tool && tool.reversibility === 'recoverable').map(
      (tool) => tool.name,
    );
    expect(permanent).toEqual(['zotero_delete_item', 'zotero_delete_collection']);
    expect(recoverable).toEqual(['zotero_trash_item', 'zotero_restore_item']);
  });
});
