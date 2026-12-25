import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { loadOAuthProvider } from '../src/oauth/runtime';

/**
 * The evaluation behind using `@cloudflare/workers-oauth-provider` on Bun, kept as tests so it cannot go stale: in a fresh
 * process the library does not load on its own, and loads once `src/oauth/runtime.ts` has registered the one module it
 * lacks. Each case is a real child process, because the stand-in is process-wide once registered and a test inside this
 * process could not tell the two apart.
 */

const APP = join(import.meta.dir, '..');

async function bun(code: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, '--eval', code], {
    cwd: APP,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code: exit, stdout, stderr };
}

describe('loading the OAuth provider library on Bun', () => {
  it('fails on its own for the one module only the Workers runtime has, and for nothing else', async () => {
    const result = await bun("await import('@cloudflare/workers-oauth-provider');");
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('cloudflare:workers');
  });

  it('loads in a fresh process once the stand-in is registered, and builds an authorization server', async () => {
    const result = await bun(`
      import { loadOAuthProvider } from './src/oauth/runtime.ts';
      const library = await loadOAuthProvider();
      const server = new library.OAuthAuthorizationServer({
        issuer: 'http://127.0.0.1:1',
        resources: ['http://127.0.0.1:1/mcp'],
      });
      console.log(JSON.stringify({ server: typeof server.fetch, error: typeof library.AuthorizationError }));
    `);
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ server: 'function', error: 'function' });
  });

  it('is loaded once, whoever asks', async () => {
    const [a, b] = await Promise.all([loadOAuthProvider(), loadOAuthProvider()]);
    expect(a).toBe(b);
    expect(typeof a.OAuthAuthorizationServer).toBe('function');
    expect(typeof a.OAuthResourceServer).toBe('function');
  });
});
