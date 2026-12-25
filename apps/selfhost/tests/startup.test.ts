import { describe, expect, it } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TOKEN, withTempDir, ZOTERO_KEY } from './helpers';

/**
 * The entry point as an operator runs it: a real process, a real exit code. A failure that is not a configuration
 * problem (a store path that is a file, a port already taken) must still read as one line naming the cause, not as a
 * stack trace.
 */

const APP = join(import.meta.dir, '..');

async function start(env: Record<string, string>): Promise<{ code: number; stderr: string; stdout: string }> {
  const child = Bun.spawn([process.execPath, 'src/index.ts'], {
    cwd: APP,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      MCP_AUTH_TOKEN: TOKEN,
      ZOTERO_API_KEY: ZOTERO_KEY,
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stderr, stdout };
}

function expectOneLine(stderr: string, mentions: string): void {
  const lines = stderr.trim().split('\n');
  expect(lines.length).toBe(1);
  expect(lines[0]).toContain('eisora-selfhost:');
  expect(lines[0]).toContain(mentions);
  expect(stderr).not.toMatch(/\n\s+at\s/); // no stack frames
  expect(stderr).not.toContain('error: script'); // not Bun's own script wrapper
}

describe('a failure to start that is not a configuration problem', () => {
  it('prints one line and exits 1 when the store path is a file', async () =>
    withTempDir(async (dir) => {
      const file = join(dir, 'not-a-directory');
      await writeFile(file, 'x');
      // A real, free port: PORT=0 is refused by the configuration check before the store is ever opened.
      const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
      const port = probe.port ?? 0;
      await probe.stop(true);
      const result = await start({ STORE_DIR: file, PORT: String(port) });
      expect(result.code).toBe(1);
      expectOneLine(result.stderr, 'not-a-directory');
      expect(result.stdout).toBe('');
    }));

  it('prints one line and exits 1 when the port is already taken', async () =>
    withTempDir(async (dir) => {
      const blocker = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('busy') });
      try {
        const result = await start({ STORE_DIR: join(dir, 'store'), PORT: String(blocker.port) });
        expect(result.code).toBe(1);
        expectOneLine(result.stderr, 'start');
        expect(result.stderr).not.toContain(TOKEN);
      } finally {
        await blocker.stop(true);
      }
    }));
});
