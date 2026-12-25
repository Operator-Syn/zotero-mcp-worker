import { describe, expect, it } from 'bun:test';
import { ConfigError, loadConfig, MAX_TOKEN_LENGTH, tokenProblem } from '../src/config';
import { baseEnv, TOKEN } from './helpers';

function refusal(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.message;
    throw error;
  }
  throw new Error('expected a refusal to start');
}

describe('the token', () => {
  it('is required', () => {
    expect(refusal(baseEnv({ MCP_AUTH_TOKEN: undefined }))).toContain('MCP_AUTH_TOKEN is required');
    expect(refusal(baseEnv({ MCP_AUTH_TOKEN: '   ' }))).toContain('MCP_AUTH_TOKEN is required');
  });

  it.each([
    ['too short', 'abc123'],
    ['one character short of the minimum', 'a1b2c3d4'.repeat(4).slice(0, 31)],
    ['a template value', 'change-me-to-a-long-random-secret-value'],
    ['an example value', 'example-token-0123456789abcdefghijklmnop'],
    ['one repeated character', 'a'.repeat(64)],
    ['containing a space', `${TOKEN.slice(0, 30)} ${TOKEN.slice(30)}`],
  ])('refuses %s', (_name, token) => {
    expect(tokenProblem(token)).not.toBeNull();
    expect(refusal(baseEnv({ MCP_AUTH_TOKEN: token }))).toContain('MCP_AUTH_TOKEN');
  });

  it('accepts a generated secret', () => {
    expect(tokenProblem(TOKEN)).toBeNull();
    expect(loadConfig(baseEnv()).token).toBe(TOKEN);
  });

  it('is never quoted in a refusal', () => {
    const token = 'changeme-changeme-changeme-changeme-xyz';
    expect(refusal(baseEnv({ MCP_AUTH_TOKEN: token, PORT: 'nope' }))).not.toContain(token);
  });

  it('refuses a token longer than the authenticator can ever accept, at the same limit', () => {
    // One constant: what config accepts is exactly what the bearer check can compare.
    expect(MAX_TOKEN_LENGTH).toBe(4096);
    const longest = '0123456789abcdef'.repeat(MAX_TOKEN_LENGTH / 16);
    expect(longest.length).toBe(MAX_TOKEN_LENGTH);
    expect(tokenProblem(longest)).toBeNull();
    expect(tokenProblem(`${longest}x`)).toContain('longer than 4096');
    expect(refusal(baseEnv({ MCP_AUTH_TOKEN: `${longest}x` }))).toContain('MCP_AUTH_TOKEN');
  });

  it('trims surrounding whitespace from the token, as a .env line ending or a copied value brings, and refuses it inside', () => {
    const config = loadConfig(baseEnv({ MCP_AUTH_TOKEN: `  ${TOKEN}\n` }));
    expect(config.token).toBe(TOKEN);
    expect(refusal(baseEnv({ MCP_AUTH_TOKEN: `${TOKEN.slice(0, 30)} ${TOKEN.slice(30)}` }))).toContain('whitespace');
  });

  it('must differ from the Zotero key', () => {
    expect(refusal(baseEnv({ ZOTERO_API_KEY: TOKEN }))).toContain('must differ');
  });
});

describe('defaults', () => {
  it('binds loopback and answers to loopback names only', () => {
    const config = loadConfig(baseEnv());
    expect(config.bindAddress).toBe('127.0.0.1');
    expect(config.allowedHosts).toEqual(['localhost', '127.0.0.1', '[::1]']);
  });

  it('keeps Zotero writes off and says so to the core, which would otherwise leave them on', () => {
    const config = loadConfig(baseEnv());
    expect(config.writeEnabled).toBe(false);
    expect(config.core.ZOTERO_WRITE_ENABLED).toBe('false');
  });

  it('turns writes on only for the exact word true', () => {
    expect(loadConfig(baseEnv({ ZOTERO_WRITE_ENABLED: 'true' })).core.ZOTERO_WRITE_ENABLED).toBe('true');
    expect(loadConfig(baseEnv({ ZOTERO_WRITE_ENABLED: 'false' })).core.ZOTERO_WRITE_ENABLED).toBe('false');
    for (const value of ['1', 'yes', 'on', 'enabled', 'ture']) {
      expect(refusal(baseEnv({ ZOTERO_WRITE_ENABLED: value }))).toContain('ZOTERO_WRITE_ENABLED');
    }
  });

  it('adds the configured hosts and rejects anything that is not a plain name', () => {
    const config = loadConfig(baseEnv({ ALLOWED_HOSTS: 'Mcp.Example.com, mcp.example.com:8443 ,render' }));
    expect(config.allowedHosts).toEqual(['localhost', '127.0.0.1', '[::1]', 'mcp.example.com', 'render']);
    for (const bad of ['*.example.com', 'https://mcp.example.com', 'a b', 'mcp.example.com/x']) {
      expect(refusal(baseEnv({ ALLOWED_HOSTS: bad }))).toContain('ALLOWED_HOSTS');
    }
  });
});

describe('the renderer', () => {
  it('is optional', () => {
    const config = loadConfig(baseEnv());
    expect(config.renderConfigured).toBe(false);
    expect(config.core.RENDER_URL).toBeUndefined();
  });

  it('needs both the URL and the token, or neither', () => {
    expect(refusal(baseEnv({ RENDER_URL: 'http://render:8000' }))).toContain('go together');
    expect(refusal(baseEnv({ RENDER_TOKEN: 'x'.repeat(20) }))).toContain('go together');
  });

  it('accepts plain http on a private network, because the core does not require https', () => {
    const config = loadConfig(baseEnv({ RENDER_URL: 'http://render:8000', RENDER_TOKEN: 'r'.repeat(40) }));
    expect(config.renderConfigured).toBe(true);
    expect(config.core.RENDER_URL).toBe('http://render:8000');
  });

  it('refuses a URL that is not http(s)', () => {
    expect(refusal(baseEnv({ RENDER_URL: 'ftp://render', RENDER_TOKEN: 'r'.repeat(40) }))).toContain('RENDER_URL');
    expect(refusal(baseEnv({ RENDER_URL: 'render', RENDER_TOKEN: 'r'.repeat(40) }))).toContain('RENDER_URL');
  });
});

describe('numbers and library defaults', () => {
  it('validates the port and the body cap', () => {
    expect(loadConfig(baseEnv({ PORT: '9000' })).port).toBe(9000);
    expect(refusal(baseEnv({ PORT: '0' }))).toContain('PORT');
    expect(refusal(baseEnv({ PORT: '80.5' }))).toContain('PORT');
    expect(refusal(baseEnv({ MAX_BODY_BYTES: '10' }))).toContain('MAX_BODY_BYTES');
  });

  it('passes a valid default library through and refuses a bad one', () => {
    const config = loadConfig(baseEnv({ ZOTERO_LIBRARY_TYPE: 'Group', ZOTERO_LIBRARY_ID: '123' }));
    expect(config.core.ZOTERO_LIBRARY_TYPE).toBe('group');
    expect(config.core.ZOTERO_LIBRARY_ID).toBe('123');
    expect(refusal(baseEnv({ ZOTERO_LIBRARY_TYPE: 'team' }))).toContain('ZOTERO_LIBRARY_TYPE');
    expect(refusal(baseEnv({ ZOTERO_LIBRARY_ID: 'abc' }))).toContain('ZOTERO_LIBRARY_ID');
  });

  it('reports every problem at once', () => {
    const message = refusal({ PORT: 'x' });
    expect(message).toContain('MCP_AUTH_TOKEN');
    expect(message).toContain('ZOTERO_API_KEY');
    expect(message).toContain('PORT');
  });
});

describe('.env.example', () => {
  it('cannot be started as it is: the template token is a placeholder', async () => {
    const lines = (await Bun.file(new URL('../.env.example', import.meta.url)).text()).split('\n');
    const env: Record<string, string> = {};
    for (const line of lines) {
      const match = /^([A-Z_]+)=(.*)$/.exec(line);
      if (match?.[1] !== undefined) env[match[1]] = match[2] ?? '';
    }
    env.ZOTERO_API_KEY = 'dummy_key_for_the_test';
    expect(refusal(env)).toContain('MCP_AUTH_TOKEN looks like a placeholder');
  });
});

describe('the sign-in settings, where an operator looks for them', () => {
  const SIGN_IN_SETTINGS = [
    'MCP_AUTH_MODE',
    'PUBLIC_BASE_URL',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'OAUTH_ALLOWED_EMAILS',
    'OAUTH_REDIRECT_HOSTS',
    'OAUTH_STATE_DIR',
  ];
  const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text();

  it('are in .env.example only as comments, so the template still starts in bearer mode and still cannot be run as it is', async () => {
    const lines = (await read('../.env.example')).split('\n');
    for (const name of SIGN_IN_SETTINGS) {
      expect(lines.some((line) => line.startsWith(`# ${name}=`))).toBe(true);
      expect(lines.some((line) => line.startsWith(`${name}=`))).toBe(false);
    }
  });

  it('make a block an operator can switch on by removing the comments and adding the two Google values', async () => {
    const env: Record<string, string> = {};
    for (const line of (await read('../.env.example')).split('\n')) {
      const match = /^(?:# )?([A-Z_]+)=(.*)$/.exec(line);
      if (match?.[1] !== undefined && SIGN_IN_SETTINGS.includes(match[1])) env[match[1]] = match[2] ?? '';
    }
    env.ZOTERO_API_KEY = 'dummy_key_for_the_test';
    env.GOOGLE_CLIENT_ID = 'client-id-for-the-test.apps.googleusercontent.com';
    env.GOOGLE_CLIENT_SECRET = 'secret-for-the-test';
    const config = loadConfig(env);
    expect(config.authMode).toBe('oauth');
    expect(config.token).toBeNull();
    expect(config.oauth?.publicBaseUrl).toMatch(/^https:\/\/[a-z.]+$/);
    expect(config.oauth?.allowedEmails.length).toBeGreaterThan(0);
    // Left blank in the template, so a copy of it adds no redirect host and moves no state.
    expect(config.oauth?.redirectHosts).toEqual(['claude.ai', 'chatgpt.com']);
  });

  it('are each named in the environment page', async () => {
    const page = await read('../docs/configuration/01-environment.md');
    for (const name of SIGN_IN_SETTINGS) expect(page).toContain(`\`${name}\``);
  });
});
