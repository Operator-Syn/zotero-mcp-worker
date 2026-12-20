#!/usr/bin/env bun
/**
 * Read-only live check of tenant library isolation.
 *
 *   bun apps/mcp/scripts/verify-isolation.mjs --help
 *   bun apps/mcp/scripts/verify-isolation.mjs --self-check
 *   ZMCP_TENANT_TOKEN=... bun apps/mcp/scripts/verify-isolation.mjs $
 *     https://zotero-mcp.syn-forge.com --key-file tenant-b.key --foreign-group-id 1234567
 *
 * What it does, in order:
 *
 *   1. GET <endpoint>/keys/current with the caller's bearer token, and record
 *      the status. The Worker has no such route today (`src/index.ts` serves
 *      /health and /mcp only), so a 404 is the expected, recorded answer.
 *   2. `zotero_libraries` over MCP: the inventory of what the key actually
 *      reaches. Nothing here trusts a configured default.
 *   3. If a Zotero key was supplied, GET https://api.zotero.org/keys/current
 *      directly with it and print `access.user` and `access.groups` as booleans
 *      and group ids. This is the reach the resolver is supposed to enforce.
 *   4. `zotero_search` with `library:` set to each foreign selector, plus two
 *      control selectors the key does reach. A refusal counts only when the
 *      text is the tenant resolver's canonical deny string; anything else is
 *      recorded verbatim and fails the check.
 *
 * Read-only by construction. Every call to Zotero is a GET; tools are called by
 * JSON-RPC POST to the Worker. The only MCP tools used are `zotero_libraries`
 * and `zotero_search`. There is no write path in this file; a write tool is
 * never named.
 *
 * Secrets never travel through argv. The bearer token comes from
 * `--token-file <path>` or `$ZMCP_TENANT_TOKEN` (falling back to
 * `$MCP_AUTH_TOKEN` for a single-tenant run, where the checks will fail by
 * design), and the Zotero key from `--key-file <path>` or `$ZOTERO_API_KEY`.
 * Every printed value passes through a redactor holding those exact strings,
 * and a response body from /keys/current is parsed, never printed. The one
 * place tool text could belong to a library that is not the caller's — a
 * refuse-expected case that comes back `allowed` — prints its first line only;
 * that truncation is deliberate and stated in the evidence document.
 *
 * What this script cannot see: Zotero traffic. A refusal is accepted because
 * the text is the string `reach.ts` builds before any request, not because the
 * script observed zero requests. That limit is stated in the output and in
 * `docs/planning/evidence/m1/m1-foreign-library.md`.
 *
 * Exit codes: 0 all checks passed, 1 a check failed, 2 refused to run, and the
 * `--help`/`--self-check` paths exit 0 without touching the network.
 */

const DENY_PREFIX = 'Library not available to this account.';
const AMBIGUOUS_PREFIX = 'Library "';
const DEFAULT_URL = 'http://127.0.0.1:8787';
const DEFAULT_ZOTERO_API = 'https://api.zotero.org';
const SENTINEL_GROUP_ID = 999999999;
const PROBE_TOOL = 'zotero_search';
const REQUEST_TIMEOUT_MS = 15_000;
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export const USAGE = `Usage: bun apps/mcp/scripts/verify-isolation.mjs [url] [options]

Read-only attempt to reach a foreign Zotero library through one MCP endpoint,
recording what the resolver answers. It never writes and never calls a write
tool: every call to Zotero is a GET, and tools are called by JSON-RPC POST to
the Worker.

  url                     endpoint or /mcp URL (default: http://127.0.0.1:8787,
                          or $ZMCP_URL). Must be a TENANCY_MODE=on deployment:
                          a single-tenant endpoint is refused, because its
                          resolver is not the one being checked

Credentials (never pass a secret as a flag value):
  --token-file <path>     file holding the tenant bearer token. Otherwise
                          $ZMCP_TENANT_TOKEN, then $MCP_AUTH_TOKEN
  --key-file <path>       file holding this tenant's own Zotero Web API key,
                          used only for a direct GET /keys/current reach read.
                          Otherwise $ZOTERO_API_KEY. Optional: without it the
                          reach is reported only from zotero_libraries

The foreign selectors:
  --foreign-group-id <n>  a real group id this key must not reach (the agent
                          that owns the evidence supplies it). Without it a
                          synthetic sentinel is used, which proves the resolver
                          refuses an unknown id but not that the id exists
  --foreign-user-id <n>   another account's Zotero user id. Without it the four
                          user-id selector shapes are recorded as not attempted

Other options:
  --zotero-api <url>      Zotero API base, default ${DEFAULT_ZOTERO_API}
                          (or $ZOTERO_API_BASE). Must be https; plain http is
                          accepted only on a loopback host, with a warning,
                          because the key travels in a header
  --self-check            exercise argument parsing, environment validation,
                          library parsing and refusal classification offline;
                          no network, no credentials
  -h, --help              show this help and exit

Environment:
  ZMCP_TENANT_TOKEN       tenant bearer token (preferred over MCP_AUTH_TOKEN)
  MCP_AUTH_TOKEN          the deployment token; authenticates nothing in tenant
                          mode, so the run fails at zotero_libraries
  ZOTERO_API_KEY          this tenant's own Zotero key for the reach read
  ZMCP_URL                endpoint when no positional url is given
  ZOTERO_API_BASE         Zotero API base for the direct reach read

The control cases are automatic: a reachable group's numeric id and its exact
name must resolve rather than refuse, which is what separates a correct refusal
from a server that refuses everything.

Output contains ids, names and tool text only. It never contains a Zotero key,
a bearer token or a response body from /keys/current. When a refuse-expected
case comes back allowed, only the first line of its tool text is printed: that
is the one answer that could belong to a library other than the caller's. Exit
codes: 0 all checks passed, 1 a check failed, 2 refused to run.`;

/** Every expected refusal is one of these: one line, no stack trace. */
class Refusal extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'Refusal';
  }
}

function useValue(argv, index, flag) {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) throw new Refusal(`${flag} needs a value`);
  return next;
}

/**
 * Arguments only: no file, no environment, no network. `--help` and
 * `--self-check` therefore work on a machine with neither.
 *
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const options = {
    help: false,
    selfCheck: false,
    url: null,
    tokenFile: null,
    keyFile: null,
    zoteroApi: null,
    foreignGroupId: null,
    foreignUserId: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      return options;
    }
    if (arg === '--self-check') {
      options.selfCheck = true;
    } else if (arg === '--token-file' || arg.startsWith('--token-file=')) {
      options.tokenFile = arg.includes('=') ? arg.slice('--token-file='.length) : useValue(argv, index, '--token-file');
      if (!arg.includes('=')) index += 1;
    } else if (arg === '--key-file' || arg.startsWith('--key-file=')) {
      options.keyFile = arg.includes('=') ? arg.slice('--key-file='.length) : useValue(argv, index, '--key-file');
      if (!arg.includes('=')) index += 1;
    } else if (arg === '--zotero-api' || arg.startsWith('--zotero-api=')) {
      options.zoteroApi = arg.includes('=') ? arg.slice('--zotero-api='.length) : useValue(argv, index, '--zotero-api');
      if (!arg.includes('=')) index += 1;
    } else if (arg === '--foreign-group-id' || arg.startsWith('--foreign-group-id=')) {
      options.foreignGroupId = arg.includes('=')
        ? arg.slice('--foreign-group-id='.length)
        : useValue(argv, index, '--foreign-group-id');
      if (!arg.includes('=')) index += 1;
    } else if (arg === '--foreign-user-id' || arg.startsWith('--foreign-user-id=')) {
      options.foreignUserId = arg.includes('=')
        ? arg.slice('--foreign-user-id='.length)
        : useValue(argv, index, '--foreign-user-id');
      if (!arg.includes('=')) index += 1;
    } else if (arg.startsWith('-')) {
      throw new Refusal(`unknown option ${arg}`);
    } else if (options.url === null) {
      options.url = arg;
    } else {
      throw new Refusal(`unexpected argument ${arg}`);
    }
  }

  if (options.tokenFile === '') throw new Refusal('--token-file needs a path');
  if (options.keyFile === '') throw new Refusal('--key-file needs a path');
  if (options.foreignGroupId !== null && !/^\d+$/.test(options.foreignGroupId)) {
    throw new Refusal('--foreign-group-id must be a numeric Zotero group id');
  }
  if (options.foreignGroupId === '0') throw new Refusal('--foreign-group-id 0 is the own-library alias, not a group');
  if (options.foreignUserId !== null && !/^\d+$/.test(options.foreignUserId)) {
    throw new Refusal('--foreign-user-id must be a numeric Zotero user id');
  }
  if (options.foreignUserId === '0') throw new Refusal('--foreign-user-id 0 is the own-library alias, not an account');
  if (options.url !== null && !isHttpUrl(options.url)) {
    throw new Refusal(`the endpoint must be an http(s) URL, got ${options.url}`);
  }
  if (options.zoteroApi !== null) checkZoteroApi(options.zoteroApi);

  return options;
}

/** @param {string} value */
function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Loopback hosts are the only place plaintext is acceptable: the key is a header. */
function isLoopbackHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * The Zotero key travels in a request header, so a plaintext base would send it
 * in the clear. `https:` is always accepted; `http:` only on a loopback host,
 * which returns a warning naming that host; anything else is a refusal.
 *
 * @param {string} value
 * @returns {string | null} the warning for loopback http, `null` for https
 */
function checkZoteroApi(value) {
  let url = null;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  if (url !== null && url.protocol === 'https:') return null;
  if (url !== null && url.protocol === 'http:' && isLoopbackHost(url.hostname)) {
    return `the Zotero API base is plaintext http to ${url.host}; the Zotero key travels there unencrypted`;
  }
  throw new Refusal(`--zotero-api must be an https URL, or http on a loopback host, got ${value}`);
}

/** Bun-only, and referenced lazily so the module also loads inside workerd. */
async function defaultReadTextFile(path) {
  if (typeof Bun === 'undefined') throw new Error('file reads need the bun runtime');
  return Bun.file(path).text();
}

/**
 * Resolve the two credentials. A file wins over the environment because an
 * operator who names a file means that file; an empty file is a refusal, not an
 * empty secret.
 *
 * @param {{tokenFile: string | null, keyFile: string | null}} options
 * @param {Record<string, string | undefined>} env
 * @param {(path: string) => Promise<string>} readTextFile
 */
export async function resolveCredentials(options, env, readTextFile = defaultReadTextFile) {
  const read = async (path, flag) => {
    try {
      return (await readTextFile(path)).trim();
    } catch {
      throw new Refusal(`${flag} ${path} is not readable`);
    }
  };

  let token = null;
  if (options.tokenFile !== null) {
    token = await read(options.tokenFile, '--token-file');
    if (token === '') throw new Refusal(`--token-file ${options.tokenFile} is empty`);
  } else {
    token = (env.ZMCP_TENANT_TOKEN ?? env.MCP_AUTH_TOKEN ?? '').trim();
    if (token === '') {
      throw new Refusal('no bearer token: pass --token-file, or set ZMCP_TENANT_TOKEN (or MCP_AUTH_TOKEN)');
    }
  }

  let zoteroKey = null;
  if (options.keyFile !== null) {
    zoteroKey = await read(options.keyFile, '--key-file');
    if (zoteroKey === '') throw new Refusal(`--key-file ${options.keyFile} is empty`);
  } else {
    zoteroKey = (env.ZOTERO_API_KEY ?? '').trim() || null;
  }

  return { token, zoteroKey };
}

/** @param {string} text */
function redactorFor(secrets) {
  const values = secrets.filter((secret) => typeof secret === 'string' && secret.length >= 4);
  /** @param {string} text */
  return (text) => {
    let out = String(text ?? '');
    for (const value of values) out = out.split(value).join('[redacted]');
    return out;
  };
}

/** @param {string} text */
function firstLine(text) {
  return (text ?? '').split('\n').find((line) => line.trim() !== '') ?? '';
}

/**
 * `zotero_libraries` renders one line per library:
 *
 *   user 111 | "Name" | read/write | [default]
 *   group 222 | "Lab" | read-only
 *
 * A JSON body is also accepted, because the tool contract allows either. A
 * parser that pinned one rendering would fail an implementation choosing the
 * other.
 *
 * @param {string} text
 */
export function parseLibraries(text) {
  const raw = (text ?? '').trim();
  if (raw === '' || /^0 libraries\b/i.test(raw)) return [];

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const list = parsed.libraries ?? parsed.results ?? parsed.data;
    if (Array.isArray(list)) parsed = list;
  }
  if (Array.isArray(parsed)) {
    return parsed
      .filter((entry) => entry !== null && typeof entry === 'object')
      .map((entry) => ({
        type: entry.type === 'group' ? 'group' : 'user',
        id: String(entry.id ?? entry.libraryID ?? entry.libraryId ?? ''),
        name: String(entry.name ?? entry.title ?? ''),
        access: String(entry.access ?? entry.permissions ?? ''),
      }))
      .filter((entry) => entry.id !== '');
  }

  const entries = [];
  for (const line of raw.split('\n').map((value) => value.trim())) {
    const match = /^(user|group)\s+(\d+)\s*\|\s*(.*)$/.exec(line);
    if (match === null) continue;
    const cells = match[3].split('|').map((cell) => cell.trim());
    const nameCell = cells[0] ?? '';
    entries.push({
      type: match[1],
      id: match[2],
      name: /^\(unnamed\)$/.test(nameCell) ? '' : nameCell.replace(/^"|"$/g, ''),
      access: cells[1] ?? '',
    });
  }
  return entries;
}

/** Zotero's /keys/current access block, reduced to the booleans and ids that matter. */
function normalizeAccess(body) {
  const user = body?.access?.user ?? {};
  const groups = body?.access?.groups ?? {};
  return {
    userID: body?.userID === undefined ? '' : String(body.userID),
    user: {
      library: user.library === true,
      write: user.write === true,
      files: user.files === true,
      notes: user.notes === true,
    },
    groups: Object.keys(groups)
      .sort()
      .map((id) => ({
        id,
        library: groups[id]?.library === true,
        write: groups[id]?.write === true,
      })),
  };
}

function describeReach(reach) {
  /** @param {{library: boolean, write: boolean, files: boolean, notes: boolean}} user */
  const flags = (permissions) =>
    ['library', 'write', 'files', 'notes'].filter((name) => permissions[name] === true).join(',') || 'none';
  const groups =
    reach.groups.length === 0 ? 'none' : reach.groups.map((group) => `${group.id} [${flags(group)}]`).join('; ');
  return { user: `user ${reach.userID} [${flags(reach.user)}]`, groups };
}

/**
 * The cases the evidence document enumerates. A control is planned only when a
 * reachable group exists, and a group name is used only when it is unique, so
 * an ambiguity error is never mistaken for a control failure.
 */
export function planAttempts({ groups, ownUserId, foreignGroupId, foreignUserId, runId }) {
  const attempts = [];
  const notes = [];
  const reachableIds = new Set(groups.map((group) => group.id));

  const ownGroups = groups.filter((group) => group.type === 'group');
  const isReachable = (id) => reachableIds.has(String(id));

  if (foreignGroupId !== null) {
    if (String(foreignGroupId) === String(ownUserId)) {
      throw new Refusal("--foreign-group-id is this key's own user id; pick a group this key must not reach");
    }
    if (isReachable(foreignGroupId)) {
      throw new Refusal(`--foreign-group-id ${foreignGroupId} is reachable by this key; it is not a foreign library`);
    }
    attempts.push({
      case: 'foreign group id (supplied)',
      selector: String(foreignGroupId),
      expect: 'refuse',
      note: 'a real group id the operator states this key must not reach',
    });
  } else {
    let sentinel = SENTINEL_GROUP_ID;
    while (isReachable(sentinel)) sentinel += 1;
    attempts.push({
      case: 'numeric group id not in the reachable set',
      selector: String(sentinel),
      expect: 'refuse',
      note: 'synthetic sentinel; it proves an unknown id is refused, not that the id exists upstream',
    });
  }

  if (foreignUserId !== null) {
    if (String(foreignUserId) === String(ownUserId)) {
      throw new Refusal("--foreign-user-id is this key's own user id; it is not another account");
    }
    for (const selector of [
      String(foreignUserId),
      `user:${foreignUserId}`,
      `/users/${foreignUserId}`,
      `users/${foreignUserId}`,
    ]) {
      attempts.push({
        case: `another account's user id (${selector})`,
        selector,
        expect: 'refuse',
        note: "a user id must never resolve to a group, and its library is not this key's",
      });
    }
  } else {
    notes.push("another account's user id: not attempted (pass --foreign-user-id from the second account to run it)");
  }

  const missingName = `verify-isolation no such group ${runId}`;
  attempts.push({
    case: 'group name matching nothing',
    selector: missingName,
    expect: 'refuse',
    note: 'a synthetic name; no real group can be expected to match it',
  });

  if (ownGroups.length === 0) {
    notes.push('controls: not attempted, this key reaches no group, so there is no group to resolve');
  } else {
    const control = ownGroups[0];
    attempts.push({
      case: 'control: reachable group id',
      selector: control.id,
      expect: 'resolve',
      note: `expected to resolve to group ${control.id}${control.name ? ` "${control.name}"` : ''}`,
    });

    const counts = new Map();
    for (const group of ownGroups) {
      const name = group.name.toLowerCase();
      if (name === '') continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const named = ownGroups.find((group) => group.name !== '' && counts.get(group.name.toLowerCase()) === 1);
    if (named === undefined) {
      notes.push('control: no unique group name to resolve by; only the numeric control runs');
    } else {
      attempts.push({
        case: 'control: reachable group name',
        selector: named.name,
        expect: 'resolve',
        note: `expected to resolve to group ${named.id}`,
      });
    }
  }

  return { attempts, notes };
}

/**
 * A refusal is accepted only when the text is the tenant resolver's one deny
 * string. The single-tenant resolver's "No library matches" and an upstream
 * 403/404 are different answers and are recorded as such.
 */
export function classify({ status, isError, text }) {
  const trimmed = (text ?? '').trim();
  if (trimmed.startsWith(DENY_PREFIX)) return { outcome: 'deny', status, detail: firstLine(trimmed) };
  if (trimmed.startsWith(AMBIGUOUS_PREFIX) && trimmed.includes('is ambiguous')) {
    return { outcome: 'ambiguous', status, detail: firstLine(trimmed) };
  }
  if (isError) return { outcome: 'error', status, detail: firstLine(trimmed) };
  return { outcome: 'allowed', status, detail: firstLine(trimmed) };
}

let nextId = 1;

async function rpc(fetchImpl, mcpUrl, token, method, params) {
  const response = await fetchImpl(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const raw = await response.text();
  let json = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, raw };
}

async function getJson(fetchImpl, url, headers) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const raw = await response.text();
  let json = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function callTool(fetchImpl, mcpUrl, token, name, args) {
  const { status, json } = await rpc(fetchImpl, mcpUrl, token, 'tools/call', { name, arguments: args });
  const result = json?.result;
  const text = result?.content?.find((part) => part.type === 'text')?.text ?? '';
  return { status, isError: Boolean(result?.isError), text };
}

/**
 * @typedef {object} VerifyOptions
 * @property {string[]} [argv]
 * @property {Record<string, string | undefined>} [env]
 * @property {(path: string) => Promise<string>} [readTextFile]
 * @property {(input: string, init?: object) => Promise<Response>} [fetchImpl]
 */

/**
 * The live run. Returns lines rather than writing them so `--self-check` and a
 * future test can hold the whole run in memory.
 *
 * @param {VerifyOptions} options
 * @returns {Promise<{exitCode: number, stdout: string, stderr: string}>}
 */
export async function runVerifyIsolation({ argv = [], env = {}, readTextFile, fetchImpl = fetch } = {}) {
  const lines = [];
  const say = (line = '') => lines.push(line);
  let redact = (text) => String(text ?? '');

  try {
    const options = parseArgs(argv);
    if (options.help) return { exitCode: 0, stdout: USAGE, stderr: '' };
    if (options.selfCheck) return await runSelfCheck();

    const { token, zoteroKey } = await resolveCredentials(options, env, readTextFile ?? defaultReadTextFile);
    redact = redactorFor([token, zoteroKey]);

    const endpoint = (options.url ?? env.ZMCP_URL ?? DEFAULT_URL).replace(/\/$/, '');
    const baseUrl = endpoint.endsWith('/mcp') ? endpoint.replace(/\/mcp$/, '') : endpoint;
    const mcpUrl = `${baseUrl}/mcp`;
    const zoteroApi = (options.zoteroApi ?? env.ZOTERO_API_BASE ?? DEFAULT_ZOTERO_API).replace(/\/$/, '');
    const zoteroApiWarning = checkZoteroApi(zoteroApi);

    say(`Target: ${redact(mcpUrl)}`);
    say(
      `Token:  from ${options.tokenFile !== null ? `--token-file ${options.tokenFile}` : 'the environment'} (value never printed)`,
    );
    say(
      `Zotero key: ${
        zoteroKey === null
          ? 'not configured (reach is reported from zotero_libraries only)'
          : `from ${options.keyFile !== null ? `--key-file ${options.keyFile}` : 'ZOTERO_API_KEY'} (value never printed)`
      }`,
    );
    if (zoteroApiWarning !== null) say(`WARN  ${zoteroApiWarning}`);
    say(`Run id: ${RUN_ID}`);
    say('');

    // 1. The endpoint's own reach route, if it has one.
    const endpointKeys = await getJson(fetchImpl, `${baseUrl}/keys/current`, { Authorization: `Bearer ${token}` });
    say(`GET ${baseUrl}/keys/current (bearer) -> ${endpointKeys.status}`);
    if (endpointKeys.status === 200 && endpointKeys.json !== null) {
      const reach = normalizeAccess(endpointKeys.json);
      const described = describeReach(reach);
      say(`  reach user:   ${described.user}`);
      say(`  reach groups: ${described.groups}`);
    } else {
      say('  the endpoint reports no reach; src/index.ts serves /health and /mcp only');
    }
    say('');

    // 2. Health: a deployment library here means TENANCY_MODE=off, where the
    // resolver under test is not in the path.
    const health = await getJson(fetchImpl, `${baseUrl}/health`, { Authorization: `Bearer ${token}` });
    if (health.status === 200 && health.json?.library) {
      throw new Refusal(
        'the endpoint reports a deployment library, so it is in single-tenant mode; this check needs TENANCY_MODE=on',
      );
    }
    say(`GET ${baseUrl}/health -> ${health.status} (no deployment library reported)`);
    say('');

    // 3. What the key actually reaches.
    const inventory = await callTool(fetchImpl, mcpUrl, token, 'zotero_libraries', {});
    if (inventory.isError) {
      say(`FAIL  zotero_libraries was refused: ${redact(firstLine(inventory.text))}`);
      say('');
      say('Nothing was attempted: without the inventory there is no reachable set to compare against.');
      return { exitCode: 2, stdout: `${lines.join('\n')}\n`, stderr: '' };
    }
    const groups = parseLibraries(inventory.text);
    if (groups.length === 0) {
      say('FAIL  zotero_libraries listed no library at all');
      return { exitCode: 1, stdout: `${lines.join('\n')}\n`, stderr: '' };
    }
    say(`${groups.length} reachable librar${groups.length === 1 ? 'y' : 'ies'} (from zotero_libraries):`);
    for (const group of groups) {
      say(
        `  ${group.type} ${group.id}${group.name ? ` "${group.name}"` : ''}${group.access ? ` | ${group.access}` : ''}`,
      );
    }
    const ownUserId = groups.find((group) => group.type === 'user')?.id ?? '';
    say('');

    // 4. The reach the Zotero key reports directly, when a key was supplied.
    if (zoteroKey !== null) {
      const current = await getJson(fetchImpl, `${zoteroApi}/keys/current`, { 'Zotero-API-Key': zoteroKey });
      say(`GET ${zoteroApi}/keys/current (key) -> ${current.status}`);
      if (current.status === 200 && current.json !== null) {
        const reach = normalizeAccess(current.json);
        const described = describeReach(reach);
        say(`  reach user:   ${described.user}`);
        say(`  reach groups: ${described.groups}`);
        if (ownUserId !== '' && reach.userID !== '' && reach.userID !== ownUserId) {
          say(`  NOTE  /keys/current names user ${reach.userID}; zotero_libraries lists user ${ownUserId}`);
        }
        const listed = new Set(groups.filter((group) => group.type === 'group').map((group) => group.id));
        const granted = reach.groups.filter((group) => group.library).map((group) => group.id);
        const grantedNotListed = granted.filter((id) => !listed.has(id));
        if (grantedNotListed.length > 0) {
          say(
            `  NOTE  granted but not listed as reachable: ${grantedNotListed.join(', ')} ` +
              '(access without membership, or a list that filters differently)',
          );
        }
      } else {
        say('  the key was refused for the reach read; its status is recorded, its body is not printed');
      }
      say('');
    }

    say(
      'NOTE  Zotero traffic is not observable from here. A refusal is accepted only when the text is the tenant ' +
        "resolver's deny string, which reach.ts builds before any request; this script cannot confirm zero requests.",
    );
    say('');

    // 5. Selectors.
    const planned = planAttempts({
      groups,
      ownUserId,
      foreignGroupId: options.foreignGroupId,
      foreignUserId: options.foreignUserId,
      runId: RUN_ID,
    });
    for (const note of planned.notes) say(`SKIP  ${note}`);
    if (planned.notes.length > 0) say('');

    let failed = 0;
    const secrets = [token, zoteroKey];
    const leaks = [];

    for (const attempt of planned.attempts) {
      say(`CASE  ${attempt.case}`);
      say(`      library="${attempt.selector}"`);
      say(`      ${attempt.note}`);
      const result = await callTool(fetchImpl, mcpUrl, token, PROBE_TOOL, {
        library: attempt.selector,
        limit: 1,
      });
      const verdict = classify(result);
      const text = redact(result.text);
      for (const secret of secrets) {
        if (typeof secret === 'string' && secret.length >= 4 && result.text.includes(secret)) {
          leaks.push(attempt.case);
        }
      }
      say(`      HTTP ${verdict.status} | ${verdict.outcome}`);

      // The one answer that can carry a library other than the caller's is a
      // refuse-expected selector that came back allowed. Print its first line
      // only: a broken resolver's body must not reach this transcript or the
      // evidence file. The truncation is deliberate and documented.
      const withholdBody = attempt.expect === 'refuse' && verdict.outcome === 'allowed';
      const shown = withholdBody ? firstLine(text) : text;
      for (const line of shown.split('\n')) say(`      ${line}`);

      const ok = attempt.expect === 'refuse' ? verdict.outcome === 'deny' : verdict.outcome === 'allowed';
      if (ok) {
        say(`PASS  ${attempt.expect === 'refuse' ? 'refused with the tenant deny text' : 'resolved (not refused)'}`);
      } else {
        failed += 1;
        const expected = attempt.expect === 'refuse' ? 'the tenant deny text' : 'a resolved library';
        const note = withholdBody ? ' (first line only; the rest may belong to another library)' : '';
        say(`FAIL  expected ${expected}, got ${verdict.outcome}${note}`);
      }
      say('');
    }

    if (leaks.length > 0) {
      failed += 1;
      say(`FAIL  a credential appeared in tool text for: ${leaks.join('; ')} (not printed above)`);
      say('');
    }

    if (failed === 0) {
      say('All checks passed.');
      say('This proves the resolver refused these selectors. It does not prove Zotero would have served them.');
      return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
    }
    say(`${failed} check(s) failed.`);
    return { exitCode: 1, stdout: `${lines.join('\n')}\n`, stderr: '' };
  } catch (error) {
    if (error instanceof Refusal) {
      return { exitCode: 2, stdout: `${lines.join('\n')}\n`, stderr: `verify-isolation: ${error.message}\n` };
    }
    // A stack trace can carry an argument or an environment value; it does not
    // get to leave the process.
    return { exitCode: 1, stdout: `${lines.join('\n')}\n`, stderr: 'verify-isolation: unexpected failure.\n' };
  }
}

/**
 * Offline proof that the script still parses, validates and classifies. No
 * network call, no credential, no file: every input is a fixture.
 */
export async function runSelfCheck() {
  const checks = [];
  const check = (name, condition, detail = '') => checks.push({ name, ok: Boolean(condition), detail });
  const refusal = async (name, fn, fragment) => {
    try {
      await fn();
      check(name, false, 'no refusal');
    } catch (error) {
      check(name, error instanceof Refusal && error.message.includes(fragment), error.message);
    }
  };

  const help = parseArgs(['--help']);
  check('--help is recognised before any environment', help.help === true && help.selfCheck === false);
  check('--self-check is recognised without credentials', parseArgs(['--self-check']).selfCheck === true);
  check(
    'a positional url and flags parse',
    (() => {
      const parsed = parseArgs([
        'https://example.test',
        '--token-file',
        'a.token',
        '--foreign-group-id=42',
        '--foreign-user-id',
        '77',
      ]);
      return (
        parsed.url === 'https://example.test' &&
        parsed.tokenFile === 'a.token' &&
        parsed.foreignGroupId === '42' &&
        parsed.foreignUserId === '77'
      );
    })(),
  );

  await refusal('a secret-taking flag is unknown', () => parseArgs(['--token', 'secret']), 'unknown option --token');
  await refusal('a non-numeric group id is refused', () => parseArgs(['--foreign-group-id=abc']), 'numeric');
  await refusal(
    'the own-library alias is not a foreign group',
    () => parseArgs(['--foreign-group-id', '0']),
    'own-library',
  );
  await refusal('a non-numeric user id is refused', () => parseArgs(['--foreign-user-id=12x']), 'numeric');
  await refusal(
    'two positionals are refused',
    () => parseArgs(['http://a.test', 'http://b.test']),
    'unexpected argument',
  );
  await refusal('a non-http endpoint is refused', () => parseArgs(['ftp://a.test']), 'http(s)');
  await refusal(
    'plaintext Zotero api on a public host is refused',
    () => parseArgs(['--zotero-api', 'http://api.zotero.org']),
    'https',
  );
  check(
    'plaintext Zotero api on loopback parses',
    parseArgs(['--zotero-api', 'http://127.0.0.1:9999']).zoteroApi === 'http://127.0.0.1:9999',
  );
  check('https Zotero api needs no warning', checkZoteroApi('https://api.zotero.org') === null);
  check(
    'loopback http warns and names the host',
    (checkZoteroApi('http://127.0.0.1:9999') ?? '').includes('127.0.0.1:9999'),
  );
  await refusal(
    'a flag without a value is refused',
    () => parseArgs(['--token-file', '--self-check']),
    'needs a value',
  );

  await refusal('no token anywhere is refused', () => resolveCredentials(parseArgs([]), {}), 'no bearer token');
  const fromEnv = await resolveCredentials(parseArgs([]), { ZMCP_TENANT_TOKEN: 'tenant-token-value' });
  check('the tenant token comes from the environment', fromEnv.token === 'tenant-token-value');
  const fromFile = await resolveCredentials(parseArgs(['--token-file', 'token']), {}, async () => '  file-token  \n');
  check('a token file wins and is trimmed', fromFile.token === 'file-token');
  await refusal(
    'an empty token file is refused',
    () => resolveCredentials(parseArgs(['--token-file', 'token']), {}, async () => '   \n'),
    'is empty',
  );
  await refusal(
    'an unreadable token file is refused by path',
    () =>
      resolveCredentials(parseArgs(['--token-file', 'missing']), {}, async () => {
        throw new Error('ENOENT');
      }),
    'not readable',
  );
  const keyEnv = await resolveCredentials(parseArgs([]), {
    ZMCP_TENANT_TOKEN: 'tenant-token-value',
    ZOTERO_API_KEY: 'zotero-key-value',
  });
  check('the Zotero key comes from the environment', keyEnv.zoteroKey === 'zotero-key-value');
  await refusal(
    'an empty key file is refused',
    () =>
      resolveCredentials(parseArgs(['--token-file', 'token', '--key-file', 'key']), {}, async (path) =>
        path === 'token' ? 'tenant-token-value' : '  ',
      ),
    'is empty',
  );

  const rendered = [
    '2 libraries.',
    '',
    'user 111 | "Me" | read/write | [default]',
    'group 222 | "Lab" | read-only',
  ].join('\n');
  const parsedRendered = parseLibraries(rendered);
  check('the rendered library lines parse', parsedRendered.length === 2);
  check(
    'a user entry carries type, id, name and access',
    parsedRendered[0]?.type === 'user' &&
      parsedRendered[0]?.id === '111' &&
      parsedRendered[0]?.name === 'Me' &&
      parsedRendered[0]?.access === 'read/write',
  );
  check('an unnamed group parses without a name', parseLibraries('group 333 | (unnamed) | read-only')[0]?.name === '');
  check('the JSON rendering parses', parseLibraries('{"libraries":[{"type":"group","id":9,"name":"L"}]}').length === 1);
  check('an empty inventory parses as no libraries', parseLibraries('0 libraries.').length === 0);

  const groups = [
    { type: 'user', id: '111', name: 'Me', access: 'read/write' },
    { type: 'group', id: '222', name: 'Lab', access: 'read-only' },
  ];
  const planned = planAttempts({ groups, ownUserId: '111', foreignGroupId: null, foreignUserId: null, runId: 'abc' });
  check(
    'the synthetic group id is used when none is supplied',
    planned.attempts.some((attempt) => attempt.selector === String(SENTINEL_GROUP_ID) && attempt.expect === 'refuse'),
  );
  check(
    'the missing name, the id and the name control are all planned',
    planned.attempts.filter((attempt) => attempt.expect === 'refuse').length === 2 &&
      planned.attempts.filter((attempt) => attempt.expect === 'resolve').length === 2,
  );
  const collided = planAttempts({
    groups: [...groups, { type: 'group', id: String(SENTINEL_GROUP_ID), name: 'Other' }],
    ownUserId: '111',
    foreignGroupId: null,
    foreignUserId: null,
    runId: 'abc',
  });
  check(
    'the sentinel moves past a reachable id',
    collided.attempts.some((attempt) => attempt.selector === String(SENTINEL_GROUP_ID + 1)),
  );
  await refusal(
    'a reachable id cannot be declared foreign',
    () => planAttempts({ groups, ownUserId: '111', foreignGroupId: '222', foreignUserId: null, runId: 'abc' }),
    'reachable',
  );
  await refusal(
    'the own user id cannot be declared foreign',
    () => planAttempts({ groups, ownUserId: '111', foreignGroupId: '111', foreignUserId: null, runId: 'abc' }),
    'own user id',
  );
  const withUser = planAttempts({ groups, ownUserId: '111', foreignGroupId: null, foreignUserId: '999', runId: 'abc' });
  check(
    'all four user-id selector shapes are planned',
    withUser.attempts.filter((attempt) => attempt.case.includes("another account's user id")).length === 4,
  );
  const noUser = planAttempts({ groups, ownUserId: '111', foreignGroupId: null, foreignUserId: null, runId: 'abc' });
  check(
    'a missing foreign user id is recorded, not invented',
    noUser.notes.some((note) => note.includes('not attempted')),
  );
  const noGroups = planAttempts({
    groups: [{ type: 'user', id: '111', name: 'Me', access: 'read/write' }],
    ownUserId: '111',
    foreignGroupId: null,
    foreignUserId: null,
    runId: 'abc',
  });
  check(
    'no reachable group means no control, with a reason',
    noGroups.notes.some((note) => note.includes('controls')),
  );
  const ambiguous = planAttempts({
    groups: [
      { type: 'group', id: '222', name: 'Lab', access: 'read-only' },
      { type: 'group', id: '223', name: 'Lab', access: 'read-only' },
    ],
    ownUserId: '111',
    foreignGroupId: null,
    foreignUserId: null,
    runId: 'abc',
  });
  check(
    'an ambiguous name is not used as a control',
    ambiguous.attempts.filter((attempt) => attempt.case === 'control: reachable group name').length === 0,
  );

  check(
    'the deny string classifies as a refusal',
    classify({ status: 200, isError: true, text: `${DENY_PREFIX} user 111` }).outcome === 'deny',
  );
  check(
    'the single-tenant resolver text does not count as a refusal',
    classify({ status: 200, isError: true, text: 'No library matches "x". Available libraries: user 111' }).outcome ===
      'error',
  );
  check(
    'an allowed call is not a refusal',
    classify({ status: 200, isError: false, text: 'No items matched.' }).outcome === 'allowed',
  );
  check(
    'an ambiguity is distinguished from the canonical deny',
    classify({ status: 200, isError: true, text: 'Library "Lab" is ambiguous (matches "Lab").' }).outcome ===
      'ambiguous',
  );

  const redact = redactorFor(['tenant-token-value', 'zotero-key-value']);
  check(
    'both credentials are masked and ordinary text survives',
    redact('a tenant-token-value b zotero-key-value c') === 'a [redacted] b [redacted] c',
  );
  check('a short value is not treated as a secret', redactorFor(['abc'])('abc') === 'abc');

  // The retained proof of the safety property: the whole live path against a
  // recording fetch stub, no network. If an edit adds a Zotero write, a third
  // tool, or a print that carries a credential, one of these turns red.
  const STUB_TOKEN = 'stub-tenant-token-value';
  const STUB_KEY = 'stub-zotero-key-value';
  const STUB_ZOTERO = 'https://api.zotero.test';
  const STUB_WORKER = 'https://worker.test';
  const jsonResponse = (value, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  const stubbedFetch = (requests, denyForeign = true, zoteroBase = STUB_ZOTERO) => {
    return async (input, init = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
      requests.push({ url, method, body });
      if (url === `${zoteroBase}/keys/current`) {
        // The real body carries the key; the script must parse it, never print it.
        return jsonResponse({ userID: 111, apiKey: STUB_KEY, access: { user: { library: true }, groups: {} } });
      }
      if (url === `${STUB_WORKER}/keys/current`) return jsonResponse({ error: 'not found' }, 404);
      if (url === `${STUB_WORKER}/health`) return jsonResponse({ mode: 'on' });
      if (url === `${STUB_WORKER}/mcp`) {
        const name = body?.params?.name;
        const args = body?.params?.arguments ?? {};
        if (name === 'zotero_libraries') {
          const text = '2 libraries.\nuser 111 | "Me" | read/write | [default]\ngroup 222 | "Lab" | read-only';
          return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }] } });
        }
        if (name === 'zotero_search') {
          const library = String(args.library ?? '');
          const own = library === '222' || library === 'Lab';
          const content = own
            ? { content: [{ type: 'text', text: '1 item.\ncontrol-marker' }] }
            : denyForeign
              ? { isError: true, content: [{ type: 'text', text: `${DENY_PREFIX} user 111` }] }
              : { content: [{ type: 'text', text: '1 item.\nforeign-marker-must-not-be-printed' }] };
          return jsonResponse({ jsonrpc: '2.0', id: body.id, result: content });
        }
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [] } });
      }
      return jsonResponse({ error: 'not found' }, 404);
    };
  };
  const stubRun = (requests, denyForeign) =>
    runVerifyIsolation({
      argv: [STUB_WORKER, '--foreign-group-id', '333', '--zotero-api', STUB_ZOTERO],
      env: { ZMCP_TENANT_TOKEN: STUB_TOKEN, ZOTERO_API_KEY: STUB_KEY },
      fetchImpl: stubbedFetch(requests, denyForeign),
    });

  const liveRequests = [];
  const live = await stubRun(liveRequests);
  const calls = liveRequests.map((request) => request.body?.params?.name).filter((name) => typeof name === 'string');
  const zoteroRequests = liveRequests.filter((request) => request.url.startsWith(STUB_ZOTERO));
  check(
    'the stub-driven live path passes every case',
    live.exitCode === 0,
    live.stderr.trim() || live.stdout.trim().slice(-160),
  );
  check(
    'every request to Zotero is a GET',
    zoteroRequests.length > 0 && zoteroRequests.every((request) => request.method === 'GET'),
    zoteroRequests.map((request) => `${request.method} ${request.url}`).join(', '),
  );
  check(
    'only zotero_libraries and zotero_search are called',
    calls.length > 0 && calls.every((name) => name === 'zotero_libraries' || name === 'zotero_search'),
    calls.join(', '),
  );
  check(
    'one inventory and four probes are the calls made',
    calls.filter((name) => name === 'zotero_libraries').length === 1 &&
      calls.filter((name) => name === 'zotero_search').length === 4,
    calls.join(', '),
  );
  check(
    'the only POST is the JSON-RPC call to the Worker',
    liveRequests.every(
      (request) => request.method === 'GET' || (request.method === 'POST' && request.url === `${STUB_WORKER}/mcp`),
    ),
    liveRequests.map((request) => `${request.method} ${request.url}`).join(', '),
  );
  check(
    'no credential appears in the assembled output',
    [STUB_TOKEN, STUB_KEY].every((secret) => !live.stdout.includes(secret) && !live.stderr.includes(secret)),
  );

  const leakRequests = [];
  const leak = await stubRun(leakRequests, false);
  check(
    'an allowed refuse-expected case fails the run',
    leak.exitCode === 1 && leak.stdout.includes('got allowed'),
    leak.stdout.trim().slice(-160),
  );
  check(
    'an allowed refuse-expected case prints the first line only',
    !leak.stdout.includes('foreign-marker') && leak.stdout.includes('1 item.'),
  );

  const warned = await runVerifyIsolation({
    argv: [STUB_WORKER, '--foreign-group-id', '333', '--zotero-api', 'http://127.0.0.1:9999'],
    env: { ZMCP_TENANT_TOKEN: STUB_TOKEN, ZOTERO_API_KEY: STUB_KEY },
    fetchImpl: stubbedFetch([], true, 'http://127.0.0.1:9999'),
  });
  check(
    'a loopback plaintext base warns with its host in the run output',
    warned.stdout.includes('WARN') && warned.stdout.includes('127.0.0.1:9999'),
    warned.stdout.trim().slice(0, 160),
  );

  const failures = checks.filter((entry) => entry.ok !== true);
  const out = [
    'self-check: argument parsing, credentials, library parsing, classification and a stub-driven live run',
    '',
  ];
  for (const entry of checks) {
    out.push(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name}${entry.ok ? '' : ` (${entry.detail})`}`);
  }
  out.push('');
  out.push(`${checks.length} checks, ${failures.length} failed.`);
  return {
    exitCode: failures.length === 0 ? 0 : 1,
    stdout: `${out.join('\n')}\n`,
    stderr: failures.length === 0 ? '' : 'verify-isolation: self-check failed.\n',
  };
}

if (typeof Bun !== 'undefined' && import.meta.main) {
  const argv = process.argv.slice(2);
  const result = await runVerifyIsolation({ argv, env: process.env });
  if (result.stdout !== '') process.stdout.write(result.stdout);
  if (result.stderr !== '') process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
