/**
 * Everything the server reads from its environment, validated once at start.
 *
 * The rule is to refuse rather than to guess: a missing or weak token, a half-set renderer or a value that is neither
 * `true` nor `false` where it decides what the server may do all stop the start with a message that names the variable
 * and never quotes a secret. The core's own defaults are the reason this is strict: it leaves Zotero writes ON when
 * `ZOTERO_WRITE_ENABLED` is absent, so this host must always say the word explicitly.
 */

import { join } from 'node:path';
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

/** How a caller proves who it is: the static bearer token (the default), Google sign-in with OAuth, or both. */
export const AUTH_MODES = ['bearer', 'oauth', 'both'] as const;
export type AuthMode = (typeof AUTH_MODES)[number];
/** The only https hosts a connector may register a redirect URI on unless the operator names more. */
export const DEFAULT_REDIRECT_HOSTS: readonly string[] = ['claude.ai', 'chatgpt.com'];
/** A personal server has a handful of accounts; more than this is a pasted directory, not an allow-list. */
export const MAX_ALLOWED_EMAILS = 50;
/** Every setting only Google sign-in reads. Set while the mode is `bearer`, they would be silently ignored: a refusal. */
const OAUTH_SETTINGS = [
  'PUBLIC_BASE_URL',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'OAUTH_ALLOWED_EMAILS',
  'OAUTH_STATE_DIR',
  'OAUTH_REDIRECT_HOSTS',
] as const;

export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Refusing to start:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** What Google sign-in needs, present only when `authMode` is `oauth` or `both`. The secret is never logged. */
export interface OAuthConfig {
  /** The address clients reach this server at, as an origin: the OAuth issuer, and the base of every URL it publishes. */
  publicBaseUrl: string;
  /** The one resource tokens are issued for, and the audience they are bound to: `<publicBaseUrl>/mcp`. */
  resource: string;
  googleClientId: string;
  googleClientSecret: string;
  /** Lower-case, exact Google account addresses. Never empty. */
  allowedEmails: readonly string[];
  /** The https host names a connector may register a redirect URI on (loopback is always allowed). */
  redirectHosts: readonly string[];
  /** Where registered clients, grants and token hashes are kept between restarts. */
  stateDir: string;
}

export interface Config {
  bindAddress: string;
  port: number;
  authMode: AuthMode;
  /** The static bearer token callers may present, or null when the mode is `oauth`. Never logged. */
  token: string | null;
  /** Google sign-in, or null when the mode is `bearer`. */
  oauth: OAuthConfig | null;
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

/** `https` only, except a loopback name for trying it on one machine; the address alone, with no path or credentials. */
function publicOrigin(raw: string, problems: string[]): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push('PUBLIC_BASE_URL must be an https address such as https://mcp.example.com');
    return null;
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname))) {
    problems.push('PUBLIC_BASE_URL must be https; plain http is accepted only for localhost, 127.0.0.1 and [::1]');
    return null;
  }
  if (url.username !== '' || url.password !== '') {
    problems.push('PUBLIC_BASE_URL must not carry a user name or password');
    return null;
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    problems.push('PUBLIC_BASE_URL must be the address alone, with no path, query or fragment: serve it at the root');
    return null;
  }
  return url;
}

const EMAIL_ADDRESS =
  /^[a-z0-9.!#$%&'+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** Exact Google account addresses, lower-cased and de-duplicated. A wildcard or a bare domain is a refusal, not a guess. */
function emailList(raw: string, problems: string[]): string[] {
  const entries = raw.split(/[\s,;]+/).filter((entry) => entry !== '');
  const emails: string[] = [];
  entries.forEach((entry, index) => {
    const email = entry.toLowerCase();
    if (email.length > 254 || !EMAIL_ADDRESS.test(email)) {
      problems.push(
        `OAUTH_ALLOWED_EMAILS entry ${index + 1} is not a plain email address (wildcards, domains and display names are not supported)`,
      );
    } else if (!emails.includes(email)) {
      emails.push(email);
    }
  });
  if (entries.length > MAX_ALLOWED_EMAILS) {
    problems.push(`OAUTH_ALLOWED_EMAILS lists ${entries.length} entries; at most ${MAX_ALLOWED_EMAILS} are accepted`);
  }
  return emails;
}

/** Host names a connector may register on: the built-in two, then the operator's, each a plain name with a dot. */
function redirectHostList(raw: string, problems: string[]): string[] {
  const hosts = [...DEFAULT_REDIRECT_HOSTS];
  for (const entry of raw.split(/[\s,;]+/).filter((item) => item !== '')) {
    const hostname = hostnameEntry(entry);
    if (hostname === null || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hostname) || /^[0-9.]+$/.test(hostname)) {
      problems.push('OAUTH_REDIRECT_HOSTS entries must be plain host names such as app.example.com');
    } else if (!hosts.includes(hostname)) {
      hosts.push(hostname);
    }
  }
  return hosts;
}

/** A Google OAuth client ID or secret: one unbroken string. Never quoted back. */
function googleCredential(env: Record<string, string | undefined>, name: string, problems: string[]): string {
  const value = text(env, name);
  if (value === '') problems.push(`${name} is required: it comes from the OAuth client you create in Google Cloud`);
  else if (/[\s\p{Cc}]/u.test(value) || value.length > 256) problems.push(`${name} is not a valid value`);
  return value;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];

  const modeText = text(env, 'MCP_AUTH_MODE').toLowerCase();
  const authMode = AUTH_MODES.find((mode) => mode === modeText) ?? (modeText === '' ? 'bearer' : null);
  if (authMode === null) problems.push('MCP_AUTH_MODE must be "bearer", "oauth" or "both" (unset means bearer)');
  const wantsToken = authMode !== 'oauth';

  // Surrounding whitespace is trimmed (a `.env` line ending, a copied value); whitespace inside is refused below. In
  // `oauth` mode no static token is accepted, so nothing is read from the variable: a refusal about a value the server
  // would never use is noise, and a token that stays in a shared `.env` is simply not honoured.
  const token = wantsToken ? text(env, 'MCP_AUTH_TOKEN') : '';
  if (wantsToken) {
    if (token === '') {
      problems.push(
        'MCP_AUTH_TOKEN is required: the bearer token every request must present (try `openssl rand -hex 32`)',
      );
    } else {
      const reason = tokenProblem(token);
      if (reason !== null)
        problems.push(`MCP_AUTH_TOKEN ${reason}; use a generated secret such as \`openssl rand -hex 32\``);
    }
  }

  const zoteroKey = text(env, 'ZOTERO_API_KEY');
  if (zoteroKey === '') {
    problems.push('ZOTERO_API_KEY is required: a Zotero Web API key from https://www.zotero.org/settings/keys');
  } else if (/\s/.test(zoteroKey)) {
    problems.push('ZOTERO_API_KEY must not contain whitespace');
  } else if (token !== '' && zoteroKey === token) {
    problems.push('ZOTERO_API_KEY and MCP_AUTH_TOKEN must differ: one leaked value would otherwise give up both');
  }

  const storeDir = text(env, 'STORE_DIR') || './data';
  let oauth: OAuthConfig | null = null;
  let publicHost: string | null = null;
  if (authMode === 'bearer') {
    const stray = OAUTH_SETTINGS.filter((name) => text(env, name) !== '');
    if (stray.length > 0) {
      problems.push(
        `${stray.join(', ')} ${stray.length === 1 ? 'is' : 'are'} set but MCP_AUTH_MODE is bearer, which would ignore ${stray.length === 1 ? 'it' : 'them'}: set MCP_AUTH_MODE to "oauth" (or "both"), or remove ${stray.length === 1 ? 'it' : 'them'}`,
      );
    }
  } else if (authMode !== null) {
    const rawBase = text(env, 'PUBLIC_BASE_URL');
    const base = rawBase === '' ? null : publicOrigin(rawBase, problems);
    if (rawBase === '') {
      problems.push(
        'PUBLIC_BASE_URL is required: the https address clients reach this server at, such as https://mcp.example.com',
      );
    }
    const googleClientId = googleCredential(env, 'GOOGLE_CLIENT_ID', problems);
    const googleClientSecret = googleCredential(env, 'GOOGLE_CLIENT_SECRET', problems);
    const rawEmails = text(env, 'OAUTH_ALLOWED_EMAILS');
    const allowedEmails = emailList(rawEmails, problems);
    if (rawEmails.split(/[\s,;]+/).every((entry) => entry === '')) {
      problems.push(
        'OAUTH_ALLOWED_EMAILS is required: the Google accounts allowed to sign in, comma separated; an empty list would let no one in',
      );
    }
    const redirectHosts = redirectHostList(text(env, 'OAUTH_REDIRECT_HOSTS'), problems);
    if (base !== null) {
      publicHost = base.hostname;
      oauth = {
        publicBaseUrl: base.origin,
        resource: `${base.origin}/mcp`,
        googleClientId,
        googleClientSecret,
        allowedEmails,
        redirectHosts,
        stateDir: text(env, 'OAUTH_STATE_DIR') || join(storeDir, 'oauth'),
      };
    }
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
  // The public name is already stated once, in `PUBLIC_BASE_URL`; a second setting for it would only be a way to get it
  // wrong. A proxy still has to preserve `Host`: the name is added here, not guessed from a forwarded header.
  const allowedHosts = [...new Set([...LOOPBACK_HOSTS, ...extraHosts, ...(publicHost === null ? [] : [publicHost])])];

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

  if (problems.length > 0 || authMode === null) throw new ConfigError(problems);

  const style = text(env, 'DEFAULT_STYLE');

  return {
    bindAddress,
    port,
    authMode,
    token: wantsToken ? token : null,
    oauth,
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
