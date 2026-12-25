import { describe, expect, it } from 'bun:test';
import { ConfigError, DEFAULT_REDIRECT_HOSTS, loadConfig, MAX_ALLOWED_EMAILS } from '../src/config';
import {
  baseEnv,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  OWNER_EMAIL,
  oauthConfigFor,
  oauthEnv,
  PUBLIC_URL,
  TOKEN,
} from './helpers';

function refusal(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.message;
    throw error;
  }
  throw new Error('expected a refusal to start');
}

describe('the sign-in mode', () => {
  it('is the bearer token unless the operator says otherwise, and nothing about OAuth is built', () => {
    const config = loadConfig(baseEnv());
    expect(config.authMode).toBe('bearer');
    expect(config.token).toBe(TOKEN);
    expect(config.oauth).toBeNull();
    expect(loadConfig(baseEnv({ MCP_AUTH_MODE: '  Bearer ' })).authMode).toBe('bearer');
  });

  it.each(['google', 'oauth2', 'both,oauth', 'true', '1', 'none'])('refuses %s', (mode) => {
    expect(refusal(baseEnv({ MCP_AUTH_MODE: mode }))).toContain('MCP_AUTH_MODE must be');
  });

  it('refuses OAuth settings that bearer mode would silently ignore, naming them and never their values', () => {
    const message = refusal(
      baseEnv({
        PUBLIC_BASE_URL: PUBLIC_URL,
        GOOGLE_CLIENT_ID,
        GOOGLE_CLIENT_SECRET,
        OAUTH_ALLOWED_EMAILS: OWNER_EMAIL,
      }),
    );
    for (const name of ['PUBLIC_BASE_URL', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'OAUTH_ALLOWED_EMAILS']) {
      expect(message).toContain(name);
    }
    expect(message).toContain('MCP_AUTH_MODE');
    expect(message).not.toContain(GOOGLE_CLIENT_SECRET);
    expect(message).not.toContain(OWNER_EMAIL);
  });

  it('accepts no static token in oauth mode, whether or not one is set', () => {
    const config = oauthConfigFor();
    expect(config.authMode).toBe('oauth');
    expect(config.token).toBeNull();
    expect(oauthConfigFor({ MCP_AUTH_TOKEN: TOKEN }).token).toBeNull();
    // A weak token that would be refused in bearer mode is not read at all when nothing can use it.
    expect(oauthConfigFor({ MCP_AUTH_TOKEN: 'short' }).token).toBeNull();
  });

  it('keeps the static token only when the operator asks for both, and holds it to the same rules', () => {
    const both = oauthConfigFor({ MCP_AUTH_MODE: 'both', MCP_AUTH_TOKEN: TOKEN });
    expect(both.authMode).toBe('both');
    expect(both.token).toBe(TOKEN);
    expect(both.oauth).not.toBeNull();
    expect(refusal(oauthEnv({ MCP_AUTH_MODE: 'both' }))).toContain('MCP_AUTH_TOKEN is required');
    expect(refusal(oauthEnv({ MCP_AUTH_MODE: 'both', MCP_AUTH_TOKEN: 'short' }))).toContain('MCP_AUTH_TOKEN');
    expect(refusal(oauthEnv({ MCP_AUTH_MODE: 'both', MCP_AUTH_TOKEN: TOKEN, ZOTERO_API_KEY: TOKEN }))).toContain(
      'must differ',
    );
  });
});

describe('what Google sign-in requires', () => {
  it.each(['PUBLIC_BASE_URL', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'OAUTH_ALLOWED_EMAILS'])(
    'refuses to start without %s, set blank or not set at all',
    (name) => {
      expect(refusal(oauthEnv({ [name]: undefined }))).toContain(`${name} is required`);
      expect(refusal(oauthEnv({ [name]: '   ' }))).toContain(`${name} is required`);
    },
  );

  it('reports every missing setting at once, so one edit fixes them all', () => {
    const message = refusal(
      oauthEnv({
        PUBLIC_BASE_URL: undefined,
        GOOGLE_CLIENT_ID: undefined,
        GOOGLE_CLIENT_SECRET: undefined,
        OAUTH_ALLOWED_EMAILS: undefined,
      }),
    );
    expect(message.split('\n').filter((line) => line.startsWith('  - ')).length).toBe(4);
  });

  it('puts the Google client ID and secret in the config, trimmed, and never in a refusal', () => {
    const config = oauthConfigFor({
      GOOGLE_CLIENT_ID: ` ${GOOGLE_CLIENT_ID}\n`,
      GOOGLE_CLIENT_SECRET: ` ${GOOGLE_CLIENT_SECRET} `,
    });
    expect(config.oauth?.googleClientId).toBe(GOOGLE_CLIENT_ID);
    expect(config.oauth?.googleClientSecret).toBe(GOOGLE_CLIENT_SECRET);
    const spaced = `${GOOGLE_CLIENT_SECRET.slice(0, 10)} ${GOOGLE_CLIENT_SECRET.slice(10)}`;
    const message = refusal(oauthEnv({ GOOGLE_CLIENT_SECRET: spaced }));
    expect(message).toContain('GOOGLE_CLIENT_SECRET');
    expect(message).not.toContain(GOOGLE_CLIENT_SECRET.slice(0, 10));
    expect(refusal(oauthEnv({ GOOGLE_CLIENT_ID: 'a b' }))).toContain('GOOGLE_CLIENT_ID');
    expect(refusal(oauthEnv({ GOOGLE_CLIENT_ID: 'x'.repeat(300) }))).toContain('GOOGLE_CLIENT_ID');
  });
});

describe('the public address', () => {
  it('is https, normalised to its origin, and names the resource clients are issued tokens for', () => {
    const oauth = oauthConfigFor({ PUBLIC_BASE_URL: 'https://MCP.Example.com/' }).oauth;
    expect(oauth?.publicBaseUrl).toBe('https://mcp.example.com');
    expect(oauth?.resource).toBe('https://mcp.example.com/mcp');
    expect(oauthConfigFor({ PUBLIC_BASE_URL: 'https://mcp.example.com:8443' }).oauth?.publicBaseUrl).toBe(
      'https://mcp.example.com:8443',
    );
    expect(oauthConfigFor({ PUBLIC_BASE_URL: 'https://mcp.example.com:443' }).oauth?.publicBaseUrl).toBe(
      'https://mcp.example.com',
    );
  });

  it.each(['http://localhost:8765', 'http://127.0.0.1:8765', 'http://[::1]:8765'])(
    'accepts plain http for the loopback address %s, to try it on one machine',
    (url) => {
      expect(oauthConfigFor({ PUBLIC_BASE_URL: url }).oauth?.publicBaseUrl).toBe(url);
    },
  );

  it.each([
    ['plain http on a public name', 'http://mcp.example.com'],
    ['plain http on a private address', 'http://192.168.1.20:8765'],
    ['plain http on a look-alike of localhost', 'http://localhost.example.com'],
    ['another scheme', 'ftp://mcp.example.com'],
    ['a scheme-less name', 'mcp.example.com'],
    ['a path', 'https://mcp.example.com/zotero'],
    ['a query', 'https://mcp.example.com/?a=1'],
    ['a fragment', 'https://mcp.example.com/#x'],
    ['credentials', 'https://user:pass@mcp.example.com'],
    ['nonsense', 'not a url'],
  ])('refuses %s', (_name, url) => {
    const message = refusal(oauthEnv({ PUBLIC_BASE_URL: url }));
    expect(message).toContain('PUBLIC_BASE_URL');
    expect(message).not.toContain('pass@');
  });

  it('is added to the host names the server answers to, once, so the proxy needs no second setting', () => {
    expect(oauthConfigFor().allowedHosts).toContain('mcp.example.com');
    const twice = oauthConfigFor({ ALLOWED_HOSTS: 'mcp.example.com,other.example.com' }).allowedHosts;
    expect(twice.filter((host) => host === 'mcp.example.com').length).toBe(1);
    expect(twice).toContain('other.example.com');
    expect(twice).toContain('localhost');
  });

  it('adds nothing to the allowed hosts when OAuth is off', () => {
    expect(loadConfig(baseEnv()).allowedHosts).not.toContain('mcp.example.com');
  });
});

describe('the allow-list of Google accounts', () => {
  it.each([
    ['empty', ''],
    ['blank', '  \n '],
    ['only separators', ' , ;, '],
  ])('is required: %s refuses to start', (_name, list) => {
    expect(refusal(oauthEnv({ OAUTH_ALLOWED_EMAILS: list }))).toContain('OAUTH_ALLOWED_EMAILS is required');
  });

  it.each([
    ['a wildcard', '*'],
    ['a wildcard local part', '*@example.com'],
    ['a whole domain', '@example.com'],
    ['a bare domain', 'example.com'],
    ['a name with no domain dot', 'owner@localhost'],
    ['two addresses run together', 'a@example.comb@example.com'],
    ['a display name', 'Owner <owner@example.com>'],
    ['a quoted local part', '"owner"@example.com'],
    ['a trailing dot', 'owner@example.com.'],
    ['a leading hyphen in a label', 'owner@-example.com'],
  ])('refuses %s as an entry, because only exact accounts are allowed', (_name, entry) => {
    const message = refusal(oauthEnv({ OAUTH_ALLOWED_EMAILS: `${OWNER_EMAIL}, ${entry}` }));
    expect(message).toContain('OAUTH_ALLOWED_EMAILS');
    expect(message).toContain('entry 2');
  });

  it('lower-cases, trims and de-duplicates, whatever separates the entries', () => {
    const list = ' Owner@Example.COM,\nsecond@example.org;  third@example.net owner@example.com ';
    expect(oauthConfigFor({ OAUTH_ALLOWED_EMAILS: list }).oauth?.allowedEmails).toEqual([
      'owner@example.com',
      'second@example.org',
      'third@example.net',
    ]);
  });

  it('is bounded, so a pasted directory is a mistake and not an allow-list', () => {
    const many = Array.from({ length: MAX_ALLOWED_EMAILS + 1 }, (_value, index) => `user${index}@example.com`);
    expect(refusal(oauthEnv({ OAUTH_ALLOWED_EMAILS: many.join(',') }))).toContain(`at most ${MAX_ALLOWED_EMAILS}`);
    expect(
      oauthConfigFor({ OAUTH_ALLOWED_EMAILS: many.slice(0, MAX_ALLOWED_EMAILS).join(',') }).oauth?.allowedEmails.length,
    ).toBe(MAX_ALLOWED_EMAILS);
  });

  it('is never quoted in a refusal', () => {
    const message = refusal(oauthEnv({ OAUTH_ALLOWED_EMAILS: 'secret.person@example.com, nonsense' }));
    expect(message).not.toContain('secret.person');
  });
});

describe('where OAuth state lives and which connectors may register', () => {
  it('keeps its state beside the stored copies by default, and where the operator says otherwise', () => {
    expect(oauthConfigFor().oauth?.stateDir).toBe('data/oauth');
    expect(oauthConfigFor({ STORE_DIR: '/srv/eisora' }).oauth?.stateDir).toBe('/srv/eisora/oauth');
    expect(oauthConfigFor({ OAUTH_STATE_DIR: '/var/lib/eisora-oauth' }).oauth?.stateDir).toBe('/var/lib/eisora-oauth');
  });

  it('lets only the two connectors and local clients register, and more only by name', () => {
    expect(oauthConfigFor().oauth?.redirectHosts).toEqual([...DEFAULT_REDIRECT_HOSTS]);
    expect([...DEFAULT_REDIRECT_HOSTS]).toEqual(['claude.ai', 'chatgpt.com']);
    expect(oauthConfigFor({ OAUTH_REDIRECT_HOSTS: 'Example.Org, claude.ai' }).oauth?.redirectHosts).toEqual([
      'claude.ai',
      'chatgpt.com',
      'example.org',
    ]);
  });

  it.each(['*.example.org', 'https://example.org', 'example.org/path', 'user@example.org', 'a b'])(
    'refuses %s as a redirect host',
    (entry) => {
      expect(refusal(oauthEnv({ OAUTH_REDIRECT_HOSTS: entry }))).toContain('OAUTH_REDIRECT_HOSTS');
    },
  );
});
