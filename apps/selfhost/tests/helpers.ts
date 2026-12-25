import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Config, loadConfig } from '../src/config';

/** A generated-looking token that passes `tokenProblem`; a test value, never a real credential. */
export const TOKEN = 'a3f9c2d17b8e4a60915d2c7e8f1b3a4d6e0c9b8a7f6e5d4c3b2a1908f7e6d5c4';
export const ZOTERO_KEY = 'zk_test_dummy_key_0000000000';

export const baseEnv = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  MCP_AUTH_TOKEN: TOKEN,
  ZOTERO_API_KEY: ZOTERO_KEY,
  ...overrides,
});

export const configFor = (overrides: Record<string, string | undefined> = {}): Config => loadConfig(baseEnv(overrides));

export async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'eisora-selfhost-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
