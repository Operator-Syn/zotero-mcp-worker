/**
 * Everything the server reads from its environment, validated once at start.
 *
 * The rule is to refuse rather than to guess: a missing or weak token, a half-set renderer or a value that is neither
 * `true` nor `false` where it decides what the server may do all stop the start with a message that names the variable
 * and never quotes a secret. The core's own defaults are the reason this is strict: it leaves Zotero writes ON when
 * `ZOTERO_WRITE_ENABLED` is absent, so this host must always say the word explicitly.
 */

import type { McpCoreEnv } from '@zmcp/mcp-core';

export const DEFAULT_PORT = 8765;
/** Loopback: a server started directly is reachable from this machine only. A container sets `BIND_ADDRESS=0.0.0.0`. */
export const DEFAULT_BIND_ADDRESS = '127.0.0.1';
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
export const MIN_TOKEN_LENGTH = 32;
/**
 * The longest token the bearer check will ever compare (`auth.ts` imports this constant, so the two cannot disagree).
 * A longer one could never authenticate, so it is refused at start rather than accepted and always refused.
 */
export const MAX_TOKEN_LENGTH = 4096;
/** Names a browser or a local client reaches this server by when nothing else is configured. */
export const LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Refusing to start:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export interface Config {
  bindAddress: string;
  port: number;
  /** The bearer token callers must present. Never logged. */
  token: string;
  maxBodyBytes: number;
  /** Lower-case hostnames this server answers to, loopback names included. Port is not part of the name. */
  allowedHosts: readonly string[];
  storeDir: string;
  writeEnabled: boolean;
  /** What the core reads. Built here so the explicit write switch cannot be forgotten by a caller. */
  core: Omit<McpCoreEnv, 'PDF_BUCKET'>;
  renderConfigured: boolean;
}

const PLACEHOLDER_WORDS = [
  'changeme',
  'change-me',
  'change_me',
  'replace',
  'placeholder',
  'example',
  'your-',
  'your_',
  'yourtoken',
  'insert',
  'todo',
  'secret-here',
  'token-here',
  'dummy',
] as const;

/**
 * Why a token is not acceptable, or null when it is. The reason never repeats the token. A token has to be long enough
 * to be unguessable and must not be the template value somebody forgot to replace; `openssl rand -hex 32` passes.
 */
export function tokenProblem(token: string): string | null {
  if (token.length < MIN_TOKEN_LENGTH) return `is shorter than ${MIN_TOKEN_LENGTH} characters`;
  if (token.length > MAX_TOKEN_LENGTH) return `is longer than ${MAX_TOKEN_LENGTH} characters`;
  if (/[\s\p{Cc}]/u.test(token)) return 'contains whitespace or a control character';
  const lower = token.toLowerCase();
  if (PLACEHOLDER_WORDS.some((word) => lower.includes(word))) return 'looks like a placeholder, not a generated secret';
  if (new Set(token).size < 8) return 'has too few distinct characters to be random';
  return null;
}

function text(env: Record<string, string | undefined>, name: string): string {
  return (env[name] ?? '').trim();
}

/** A positive integer in range, or a problem. `undefined` when the variable is unset. */
function integer(
  env: Record<string, string | undefined>,
  name: string,
  range: { min: number; max: number },
  problems: string[],
): number | undefined {
  const raw = text(env, name);
  if (raw === '') return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < range.min || value > range.max) {
    problems.push(`${name} must be a whole number from ${range.min} to ${range.max}`);
    return undefined;
  }
  return value;
}

/** `true` or `false` only. Anything else is a refusal: a typo in a safety switch must not pick a side. */
function strictBoolean(env: Record<string, string | undefined>, name: string, problems: string[]): boolean {
  const raw = text(env, name).toLowerCase();
  if (raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  problems.push(`${name} must be exactly "true" or "false" (unset means false)`);
  return false;
}

/** One entry of `ALLOWED_HOSTS` as the lower-case hostname it names, or null when it is not a plain host name. */
function hostnameEntry(entry: string): string | null {
  if (/[\s/\\?#@*]/.test(entry)) return null;
  try {
    const url = new URL(`http://${entry}`);
    return url.hostname === '' ? null : url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];

  // Surrounding whitespace is trimmed (a `.env` line ending, a copied value); whitespace inside is refused below.
  const token = text(env, 'MCP_AUTH_TOKEN');
  if (token === '') {
    problems.push(
      'MCP_AUTH_TOKEN is required: the bearer token every request must present (try `openssl rand -hex 32`)',
    );
  } else {
    const reason = tokenProblem(token);
    if (reason !== null)
      problems.push(`MCP_AUTH_TOKEN ${reason}; use a generated secret such as \`openssl rand -hex 32\``);
  }

  const zoteroKey = text(env, 'ZOTERO_API_KEY');
  if (zoteroKey === '') {
    problems.push('ZOTERO_API_KEY is required: a Zotero Web API key from https://www.zotero.org/settings/keys');
  } else if (/\s/.test(zoteroKey)) {
    problems.push('ZOTERO_API_KEY must not contain whitespace');
  } else if (zoteroKey === token) {
    problems.push('ZOTERO_API_KEY and MCP_AUTH_TOKEN must differ: one leaked value would otherwise give up both');
  }

  const port = integer(env, 'PORT', { min: 1, max: 65535 }, problems) ?? DEFAULT_PORT;
  const bindAddress = text(env, 'BIND_ADDRESS') || DEFAULT_BIND_ADDRESS;
  const maxBodyBytes =
    integer(env, 'MAX_BODY_BYTES', { min: 1024, max: 64 * 1024 * 1024 }, problems) ?? DEFAULT_MAX_BODY_BYTES;

  const extraHosts: string[] = [];
  for (const entry of text(env, 'ALLOWED_HOSTS').split(',')) {
    const trimmed = entry.trim();
    if (trimmed === '') continue;
    const hostname = hostnameEntry(trimmed);
    if (hostname === null) problems.push('ALLOWED_HOSTS entries must be plain host names such as mcp.example.com');
    else extraHosts.push(hostname);
  }
  const allowedHosts = [...new Set([...LOOPBACK_HOSTS, ...extraHosts])];

  const writeEnabled = strictBoolean(env, 'ZOTERO_WRITE_ENABLED', problems);

  const libraryType = text(env, 'ZOTERO_LIBRARY_TYPE').toLowerCase();
  if (libraryType !== '' && libraryType !== 'user' && libraryType !== 'group') {
    problems.push('ZOTERO_LIBRARY_TYPE must be "user" or "group"');
  }
  const libraryId = text(env, 'ZOTERO_LIBRARY_ID');
  if (libraryId !== '' && !/^\d+$/.test(libraryId)) problems.push('ZOTERO_LIBRARY_ID must be a numeric id');
  const userId = text(env, 'ZOTERO_USER_ID');
  if (userId !== '' && !/^\d+$/.test(userId)) problems.push('ZOTERO_USER_ID must be a numeric id');
  const concurrency = integer(env, 'ZOTERO_MAX_CONCURRENCY', { min: 1, max: 10 }, problems);

  const renderUrl = text(env, 'RENDER_URL');
  const renderToken = text(env, 'RENDER_TOKEN');
  if ((renderUrl === '') !== (renderToken === '')) {
    problems.push('RENDER_URL and RENDER_TOKEN go together: set both to enable page rendering, or neither');
  }
  if (renderUrl !== '') {
    try {
      const parsed = new URL(renderUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        problems.push('RENDER_URL must be an http(s) URL');
    } catch {
      problems.push('RENDER_URL must be a valid URL such as http://render:8000');
    }
  }

  if (problems.length > 0) throw new ConfigError(problems);

  const storeDir = text(env, 'STORE_DIR') || './data';
  const style = text(env, 'DEFAULT_STYLE');

  return {
    bindAddress,
    port,
    token,
    maxBodyBytes,
    allowedHosts,
    storeDir,
    writeEnabled,
    renderConfigured: renderUrl !== '',
    core: {
      ZOTERO_API_KEY: zoteroKey,
      // The core treats a missing value as "on"; always say which, so the operator's opt-in is the only way to "true".
      ZOTERO_WRITE_ENABLED: writeEnabled ? 'true' : 'false',
      ...(libraryType === '' ? {} : { ZOTERO_LIBRARY_TYPE: libraryType }),
      ...(libraryId === '' ? {} : { ZOTERO_LIBRARY_ID: libraryId }),
      ...(userId === '' ? {} : { ZOTERO_USER_ID: userId }),
      ...(concurrency === undefined ? {} : { ZOTERO_MAX_CONCURRENCY: String(concurrency) }),
      ...(style === '' ? {} : { DEFAULT_STYLE: style }),
      ...(renderUrl === '' ? {} : { RENDER_URL: renderUrl, RENDER_TOKEN: renderToken }),
    },
  };
}
