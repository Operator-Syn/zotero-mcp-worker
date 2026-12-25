import { describe, expect, it } from 'bun:test';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  OWNER_EMAIL,
  PUBLIC_URL,
  TOKEN,
  withTempDir,
  ZOTERO_KEY,
} from './helpers';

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

/** What Google sign-in needs, as an operator would set it. The values are made up; none of them is real. */
const SIGN_IN: Record<string, string> = {
  MCP_AUTH_MODE: 'oauth',
  PUBLIC_BASE_URL: PUBLIC_URL,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  OAUTH_ALLOWED_EMAILS: OWNER_EMAIL,
};

interface Serving {
  port: number;
  /** The startup line, which is all the server prints on stdout while it runs. */
  line: string;
  /** Sends SIGTERM to this one process (by the handle Bun holds, never by name) and waits for it to go. */
  stop(): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** Starts the real entry point on a free port, waits for its startup line, and hands back how to stop it. */
async function serve(env: Record<string, string>): Promise<Serving> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
  const port = probe.port ?? 0;
  await probe.stop(true);
  const child = Bun.spawn([process.execPath, 'src/index.ts'], {
    cwd: APP,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      MCP_AUTH_TOKEN: TOKEN,
      ZOTERO_API_KEY: ZOTERO_KEY,
      PORT: String(port),
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let seen = '';
  const deadline = Date.now() + 15_000;
  while (!seen.includes('\n') && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), Bun.sleep(200).then(() => null)]);
    if (chunk === null) continue;
    if (chunk.done) break;
    seen += decoder.decode(chunk.value, { stream: true });
  }
  if (!seen.includes('\n')) {
    child.kill();
    await child.exited;
    throw new Error(`no startup line; stderr: ${await new Response(child.stderr).text()}`);
  }
  return {
    port,
    line: seen.split('\n')[0] ?? '',
    stop: async () => {
      child.kill('SIGTERM');
      const code = await child.exited;
      let rest = seen.slice(seen.indexOf('\n') + 1);
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        rest += decoder.decode(chunk.value, { stream: true });
      }
      return { code, stdout: rest, stderr: await new Response(child.stderr).text() };
    },
  };
}

const call = (running: Serving, path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${running.port}${path}`, { redirect: 'manual', ...init });

describe('Google sign-in, started as an operator starts it', () => {
  it('refuses to start with no allow-list, or an empty one, and says which setting', async () => {
    for (const list of [undefined, '', ' , ; ']) {
      const env: Record<string, string> = { ...SIGN_IN };
      if (list === undefined) delete env.OAUTH_ALLOWED_EMAILS;
      else env.OAUTH_ALLOWED_EMAILS = list;
      const result = await start(env);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('OAUTH_ALLOWED_EMAILS');
      expect(result.stderr).not.toMatch(/\n\s+at\s/);
      expect(result.stdout).toBe('');
    }
  });

  it('refuses to start on an http address that is not this computer, without quoting the secret', async () => {
    const result = await start({ ...SIGN_IN, PUBLIC_BASE_URL: 'http://mcp.example.com' });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('PUBLIC_BASE_URL');
    expect(result.stderr).not.toContain(GOOGLE_CLIENT_SECRET);
    expect(result.stdout).toBe('');
  });

  it('says in one line what it accepts, without the secret, the token or an address from the list', () =>
    withTempDir(async (dir) => {
      const running = await serve({ ...SIGN_IN, STORE_DIR: join(dir, 'store') });
      const { code, stdout, stderr } = await running.stop();
      expect(code).toBe(0);
      expect(running.line).toContain(`google sign-in at ${PUBLIC_URL}`);
      expect(running.line).toContain('1 allowed account');
      expect(running.line).toContain('static token not accepted');
      for (const secret of [GOOGLE_CLIENT_SECRET, TOKEN, ZOTERO_KEY, OWNER_EMAIL]) {
        expect(`${running.line}${stdout}${stderr}`).not.toContain(secret);
      }
    }));

  it('serves discovery and the challenge, and does not honour the static token left in the environment', () =>
    withTempDir(async (dir) => {
      const running = await serve({ ...SIGN_IN, STORE_DIR: join(dir, 'store') });
      try {
        const metadata = await call(running, '/.well-known/oauth-authorization-server');
        expect(metadata.status).toBe(200);
        const body = (await metadata.json()) as { issuer: string; code_challenge_methods_supported: string[] };
        expect(body.issuer).toBe(PUBLIC_URL);
        expect(body.code_challenge_methods_supported).toEqual(['S256']);

        const none = await call(running, '/mcp', { method: 'POST', body: '{}' });
        expect(none.status).toBe(401);
        expect(none.headers.get('www-authenticate')).toContain(
          `resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"`,
        );
        const withToken = await call(running, '/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(withToken.status).toBe(401);
      } finally {
        expect((await running.stop()).code).toBe(0);
      }
    }));

  it('in both mode says so, and takes the static token as well as a sign-in', () =>
    withTempDir(async (dir) => {
      const running = await serve({ ...SIGN_IN, MCP_AUTH_MODE: 'both', STORE_DIR: join(dir, 'store') });
      try {
        expect(running.line).toContain('static token accepted');
        const listed = await call(running, '/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(listed.status).toBe(200);
        expect((await call(running, '/.well-known/oauth-authorization-server')).status).toBe(200);
      } finally {
        expect((await running.stop()).code).toBe(0);
      }
    }));

  it('keeps a registration across a restart, in a private directory', () =>
    withTempDir(async (dir) => {
      const env = { ...SIGN_IN, STORE_DIR: join(dir, 'store') };
      const callback = 'https://claude.ai/api/mcp/auth_callback';
      const first = await serve(env);
      let clientId = '';
      try {
        const registered = await call(first, '/oauth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Claude',
            redirect_uris: [callback],
            token_endpoint_auth_method: 'none',
          }),
        });
        expect(registered.status).toBe(201);
        clientId = String(((await registered.json()) as { client_id: string }).client_id);
        expect(clientId).not.toBe('');
      } finally {
        expect((await first.stop()).code).toBe(0);
      }
      expect((await stat(join(dir, 'store', 'oauth'))).mode & 0o777).toBe(0o700);

      const second = await serve(env);
      try {
        const query = new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: callback,
          code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
          code_challenge_method: 'S256',
          state: 'abc',
          resource: `${PUBLIC_URL}/mcp`,
        });
        const page = await call(second, `/authorize?${query}`);
        expect(page.status).toBe(200);
        expect(await page.text()).toContain('Claude');
      } finally {
        expect((await second.stop()).code).toBe(0);
      }
    }));

  it('prints one line and exits 1 when the sign-in state path is a file', () =>
    withTempDir(async (dir) => {
      const file = join(dir, 'not-a-directory');
      await writeFile(file, 'x');
      const result = await start({ ...SIGN_IN, STORE_DIR: join(dir, 'store'), OAUTH_STATE_DIR: file });
      expect(result.code).toBe(1);
      expectOneLine(result.stderr, 'not-a-directory');
      expect(result.stdout).toBe('');
    }));
});
