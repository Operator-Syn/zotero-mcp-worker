#!/usr/bin/env bun
/**
 * End-to-end verification of the MCP endpoint over real HTTP.
 *
 *   bun apps/mcp/scripts/verify.mjs                   # against http://127.0.0.1:8787
 *   bun apps/mcp/scripts/verify.mjs https://host/mcp  # against a deployment
 *
 * Token resolution: $MCP_AUTH_TOKEN, else the MCP_AUTH_TOKEN line of .dev.vars.
 * Every step asserts real library data, not just a 200.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2] ?? 'http://127.0.0.1:8787';
const mcpUrl = target.endsWith('/mcp') ? target : `${target.replace(/\/$/, '')}/mcp`;

function tokenFromDevVars() {
  try {
    const file = readFileSync(join(root, '.dev.vars'), 'utf8');
    const match = /^MCP_AUTH_TOKEN=(.*)$/m.exec(file);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

const token = process.env.MCP_AUTH_TOKEN ?? tokenFromDevVars();
if (!token) {
  console.error('No MCP_AUTH_TOKEN in the environment or .dev.vars.');
  process.exit(1);
}

const READ_TOOLS = [
  'zotero_libraries',
  'zotero_search',
  'zotero_get_item',
  'zotero_citation',
  'zotero_fulltext',
  'zotero_collections',
  'zotero_tags',
  'zotero_list_children',
  'zotero_get_note',
  'zotero_get_annotations',
  'zotero_download_pdf',
  'zotero_pdf_pages',
];

const WRITE_TOOLS = [
  'zotero_create_item',
  'zotero_update_item',
  'zotero_trash_item',
  'zotero_restore_item',
  'zotero_delete_item',
  'zotero_create_collection',
  'zotero_update_collection',
  'zotero_delete_collection',
];

const EXPECTED_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS];

let failed = 0;
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

let nextId = 1;
async function rpc(method, params, { auth = true, headers = {} } = {}) {
  const response = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(auth ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  const raw = await response.text();
  let json = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, raw, headers: response.headers };
}

async function callTool(name, args) {
  const { json } = await rpc('tools/call', { name, arguments: args });
  const result = json?.result;
  const text = result?.content?.find((part) => part.type === 'text')?.text ?? '';
  return { text, isError: Boolean(result?.isError), raw: json };
}

/**
 * Permissions a library entry reports. The tool may spell them read/write/
 * files/notes or nest Zotero's own flags (library/write/files/notes), where
 * `library` is the read permission, so both spellings are understood.
 */
const PERMISSION_NAMES = ['read', 'write', 'files', 'notes'];

function permissionsOf(node) {
  if (Array.isArray(node)) {
    const named = node.map(String).map((name) => (name === 'library' ? 'read' : name));
    return [...new Set(named.filter((name) => PERMISSION_NAMES.includes(name)))];
  }
  if (node === null || typeof node !== 'object') return [];
  const block = node.permissions ?? node.access;
  if (block !== undefined && block !== null) return permissionsOf(block);
  return PERMISSION_NAMES.filter((name) => node[name] === true || (name === 'read' && node.library === true));
}

/**
 * `zotero_libraries` may render its list as JSON or as lines, so both are read
 * here. Only the facts are required: an id, a type, a name and a permissions
 * block per entry, with the account library first. Pinning one rendering would
 * fail an implementation that chose the other, which the contract allows.
 */
function parseLibraries(text) {
  const raw = (text ?? '').trim();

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
        id: String(entry.id ?? entry.libraryID ?? entry.libraryId ?? ''),
        name: String(entry.name ?? entry.title ?? ''),
        type: entry.type === 'group' ? 'group' : entry.type === 'user' ? 'user' : '',
        permissions: permissionsOf(entry),
      }));
  }

  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const rows = lines.some((line) => line.includes('|')) ? lines.filter((line) => line.includes('|')) : lines;
  return rows.map((line) => {
    const cells = line.split('|').map((cell) => cell.trim());
    return {
      id: /(\d+)/.exec(line)?.[1] ?? '',
      name: cells.find((cell) => cell !== '' && !/\d/.test(cell) && !/^(group|user)$/i.test(cell)) ?? '',
      type: /\bgroup\b/i.test(line) ? 'group' : /\b(user|account|personal)\b/i.test(line) ? 'user' : '',
      permissions: PERMISSION_NAMES.filter((name) =>
        name === 'read' ? /\bread\b|\blibrary\b/i.test(line) : new RegExp(`\\b${name}\\b`, 'i').test(line),
      ),
    };
  });
}

console.log(`Target: ${mcpUrl}\n`);

// 1. Auth is enforced.
{
  const { status } = await rpc('tools/list', {}, { auth: false });
  check('unauthenticated request is rejected', status === 401, `HTTP ${status}`);
  const wrong = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer not-the-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
  });
  check('wrong token is rejected', wrong.status === 401, `HTTP ${wrong.status}`);
}

// 2. Handshake.
const init = await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'verify-script', version: '0.0.1' },
});
check(
  'initialize returns a protocol version',
  typeof init.json?.result?.protocolVersion === 'string',
  init.json?.result?.protocolVersion,
);
check('initialize reports serverInfo.name', init.json?.result?.serverInfo?.name === 'zotero-mcp');
check('initialize advertises tools capability', Boolean(init.json?.result?.capabilities?.tools));

// 3. Notification is accepted without a response body.
{
  const response = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  check('notifications/initialized returns 202', response.status === 202, `HTTP ${response.status}`);
}

// 4. Tool listing.
const list = await rpc('tools/list', {});
const tools = list.json?.result?.tools ?? [];
const toolNames = tools.map((tool) => tool.name);
const missingTools = EXPECTED_TOOLS.filter((name) => !toolNames.includes(name));
check(
  'tools/list lists the full CRUDL surface',
  missingTools.length === 0,
  missingTools.length > 0 ? `missing: ${missingTools.join(', ')}` : `${toolNames.length} tools`,
);
check(
  'every tool declares an object schema',
  tools.every((tool) => tool.inputSchema?.type === 'object'),
);

const unexpectedTools = toolNames.filter((name) => !EXPECTED_TOOLS.includes(name));
check(
  'tools/list lists exactly the twenty documented tools',
  missingTools.length === 0 && unexpectedTools.length === 0 && toolNames.length === EXPECTED_TOOLS.length,
  [
    `${toolNames.length} tool(s), ${READ_TOOLS.length} read + ${WRITE_TOOLS.length} write expected`,
    unexpectedTools.length > 0 ? `unexpected: ${unexpectedTools.join(', ')}` : null,
  ]
    .filter(Boolean)
    .join('; '),
);

// The routing argument is what makes every other check library-specific, so it
// is asserted as a schema fact on all twenty tools rather than on a sample.
const ignoredLibraryArg = tools.filter((tool) => {
  // zotero_libraries is the discovery tool itself: it takes no arguments, so it
  // is the one exception rather than a tool that forgot the routing argument.
  if (tool.name === 'zotero_libraries') return false;
  const schema = tool.inputSchema?.properties?.library;
  const required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
  return schema?.type !== 'string' || required.includes('library');
});
check(
  'every tool accepts `library` as an optional string',
  tools.length === EXPECTED_TOOLS.length && ignoredLibraryArg.length === 0,
  ignoredLibraryArg.length > 0
    ? `missing, referenced by type, or required on: ${ignoredLibraryArg.map((tool) => tool.name).join(', ')}`
    : `${tools.length - 1} tool(s), plus the argument-less zotero_libraries`,
);

// 5. Library routing: `zotero_libraries` is the inventory every `library`
// argument is resolved against, so it is checked before anything relies on it.
const libraries = await callTool('zotero_libraries', {});
check('zotero_libraries answers without an error', !libraries.isError, libraries.text.split('\n')[0] ?? '');

const libraryEntries = parseLibraries(libraries.text);
check(
  'zotero_libraries lists at least the account library',
  libraryEntries.length >= 1,
  `${libraryEntries.length} librar${libraryEntries.length === 1 ? 'y' : 'ies'} listed`,
);

const accountLibrary = libraryEntries[0];
check(
  'the account library is listed first',
  accountLibrary?.type === 'user',
  accountLibrary ? `${accountLibrary.type || 'untyped'} ${accountLibrary.id}` : 'none listed',
);
check(
  'the account library carries a permissions block',
  Boolean(accountLibrary) && accountLibrary.permissions.length > 0,
  accountLibrary?.permissions.join(', ') || 'none',
);
check(
  'every listed library carries a permissions block',
  libraryEntries.length > 0 && libraryEntries.every((entry) => entry.permissions.length > 0),
  `${libraryEntries.filter((entry) => entry.permissions.length === 0).length} without permissions`,
);

// 6. Search returns real records.
const search = await callTool('zotero_search', { limit: 3 });
const lines = search.text.split('\n').filter((line) => /^[A-Z0-9]{8} \|/.test(line));
check('zotero_search returns item lines', lines.length > 0, `${lines.length} line(s)`);
const firstKey = lines[0]?.split(' | ')[0] ?? null;
check(
  'search lines carry an 8-character item key',
  Boolean(firstKey && /^[A-Z0-9]{8}$/.test(firstKey)),
  firstKey ?? 'none',
);

if (firstKey) {
  // 7. Single record.
  const item = await callTool('zotero_get_item', { key: firstKey });
  let parsed = null;
  try {
    parsed = JSON.parse(item.text);
  } catch {
    parsed = null;
  }
  check('zotero_get_item returns JSON', parsed !== null);
  check('record carries the requested key', parsed?.key === firstKey, parsed?.key);
  check('record carries a title', typeof parsed?.title === 'string' && parsed.title.length > 0);

  // 8. Citation rendering.
  const citation = await callTool('zotero_citation', { keys: [firstKey] });
  check(
    'zotero_citation renders an entry',
    /Style: /.test(citation.text) && citation.text.length > 40,
    `${citation.text.split('\n').filter(Boolean).length} line(s)`,
  );

  // 9. Full text.
  const fulltext = await callTool('zotero_fulltext', { itemKey: firstKey, maxChars: 600 });
  check(
    'zotero_fulltext returns indexed text',
    /^Text: /.test(fulltext.text) && fulltext.text.length > 300,
    `${fulltext.text.length} chars`,
  );
}

// 10. Collections and tags.
const collections = await callTool('zotero_collections', {});
check('zotero_collections lists collections', /collection/.test(collections.text), collections.text.split('\n')[0]);
const tags = await callTool('zotero_tags', { limit: 5 });
check('zotero_tags lists tags', /tag/.test(tags.text), tags.text.split('\n')[0]);

// 11. Protocol edges.
{
  const unknown = await rpc('tools/call', { name: 'no_such_tool', arguments: {} });
  check(
    'unknown tool returns a JSON-RPC error',
    unknown.json?.error?.code === -32602,
    `code ${unknown.json?.error?.code}`,
  );
  const badMethod = await rpc('no/such/method', {});
  check('unknown method returns -32601', badMethod.json?.error?.code === -32601, `code ${badMethod.json?.error?.code}`);
  const badVersion = await rpc('tools/list', {}, { headers: { 'MCP-Protocol-Version': '1999-01-01' } });
  check('unsupported protocol version returns 400', badVersion.status === 400, `HTTP ${badVersion.status}`);
  const getMethod = await fetch(mcpUrl, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
  check('GET on the endpoint returns 405', getMethod.status === 405, `HTTP ${getMethod.status}`);
}

// 12. Health.
{
  const health = await fetch(
    `${target.endsWith('/mcp') ? target.replace(/\/mcp$/, '') : target.replace(/\/$/, '')}/health`,
  );
  const body = await health.json().catch(() => null);
  check('health endpoint answers', health.status === 200 && body?.ok === true);
}

// 13. Modern era (2026-07-28): no handshake, per-request metadata, mirrored headers.
{
  const post = async (message, headers) => {
    const response = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify(message),
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json };
  };

  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };

  const discovered = await post(
    { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta } },
    { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'server/discover' },
  );
  const supported = discovered.json?.result?.supportedVersions ?? [];
  check('server/discover lists supported versions', supported.includes('2026-07-28'), supported.join(', '));
  check(
    'server/discover reports serverInfo',
    discovered.json?.result?._meta?.['io.modelcontextprotocol/serverInfo']?.name === 'zotero-mcp',
  );

  const modernList = await post(
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: meta } },
    { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' },
  );
  check(
    'modern tools/list works without initialize',
    (modernList.json?.result?.tools ?? []).length === EXPECTED_TOOLS.length &&
      modernList.json?.result?.resultType === 'complete',
  );

  const modernCall = await post(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'zotero_search', arguments: { limit: 1 }, _meta: meta },
    },
    { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'zotero_search' },
  );
  check('modern tools/call works', !modernCall.json?.result?.isError && modernCall.status === 200);

  const noMethodHeader = await post(
    { jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: meta } },
    { 'MCP-Protocol-Version': '2026-07-28' },
  );
  check(
    'missing Mcp-Method header returns -32020',
    noMethodHeader.status === 400 && noMethodHeader.json?.error?.code === -32020,
    `HTTP ${noMethodHeader.status}`,
  );

  const mismatch = await post(
    { jsonrpc: '2.0', id: 5, method: 'tools/list', params: { _meta: meta } },
    { 'MCP-Protocol-Version': '2025-06-18', 'Mcp-Method': 'tools/list' },
  );
  check(
    'header/body version mismatch returns -32020',
    mismatch.status === 400 && mismatch.json?.error?.code === -32020,
    `HTTP ${mismatch.status}`,
  );

  const unknownVersion = await post(
    { jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} },
    { 'MCP-Protocol-Version': '1900-01-01', 'Mcp-Method': 'tools/list' },
  );
  check(
    'unsupported version returns -32022 with the supported list',
    unknownVersion.status === 400 &&
      unknownVersion.json?.error?.code === -32022 &&
      Array.isArray(unknownVersion.json?.error?.data?.supported),
    `HTTP ${unknownVersion.status}`,
  );

  const modernUnknownMethod = await post(
    { jsonrpc: '2.0', id: 7, method: 'no/such/method', params: { _meta: meta } },
    { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'no/such/method' },
  );
  check(
    'modern unknown method returns 404 with -32601',
    modernUnknownMethod.status === 404 && modernUnknownMethod.json?.error?.code === -32601,
    `HTTP ${modernUnknownMethod.status}`,
  );

  const mcpNameMismatch = await post(
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'zotero_tags', arguments: {}, _meta: meta } },
    { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'zotero_search' },
  );
  check(
    'Mcp-Name mismatch returns -32020',
    mcpNameMismatch.status === 400 && mcpNameMismatch.json?.error?.code === -32020,
  );
}

console.log(`\n${failed === 0 ? 'All checks passed.' : `${failed} check(s) failed.`}`);
process.exit(failed === 0 ? 0 : 1);
