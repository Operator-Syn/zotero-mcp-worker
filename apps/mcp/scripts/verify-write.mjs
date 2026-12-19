#!/usr/bin/env bun
/**
 * End-to-end verification of the write surface over real HTTP.
 *
 *   bun apps/mcp/scripts/verify-write.mjs --allow-write --library user
 *   bun apps/mcp/scripts/verify-write.mjs http://127.0.0.1:8787 --allow-write --library user
 *   bun apps/mcp/scripts/verify-write.mjs --allow-write --allow-group-write --library Thesis_BJY
 *
 * This script MUTATES a real Zotero library. It therefore refuses to start
 * unless it is explicitly told to write (`--allow-write`) and which library to
 * write to (`--library`). A personal library is the default target and needs
 * nothing beyond that; a group must be named explicitly out of
 * `zotero_libraries` **and** requires `--allow-group-write`, because a bad run
 * there changes records other people share. Nothing here writes to a group by
 * default, and a target that cannot be resolved through `zotero_libraries` is
 * refused rather than guessed at.
 *
 * Once the target is resolved, every tool call names it explicitly, so a run
 * never depends on the deployment's configured default library.
 *
 * Flow: create -> read back -> update -> confirm the update landed -> prove a
 * mismatched `confirm` is refused and leaves the item alone -> trash -> confirm
 * it is out of search -> restore -> confirm it is live -> trash -> permanent
 * delete -> confirm it is gone and cannot be restored. Then the same
 * create/rename/delete round trip for a collection.
 *
 * Every object it makes carries a unique `verif...` token, so leftovers are
 * identifiable. The `finally` block trashes (or, with --purge, permanently
 * deletes) anything this run left behind.
 *
 * Token resolution: $MCP_AUTH_TOKEN, else the MCP_AUTH_TOKEN line of .dev.vars.
 *
 * What this script cannot see: the HTTP status Zotero returns. The Worker turns
 * `428` (missing If-Unmodified-Since-Version) and `412` (stale version) into
 * tool text, so the version-handling invariant is covered by the unit tests,
 * not here. This script proves the round trip and the refusal rules.
 *
 * Exit codes: 0 all checks passed, 1 a check failed, 2 refused to run.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Arguments. Parsed before anything touches the network: an ambiguous
// invocation must not reach a live library.
// ---------------------------------------------------------------------------

const USAGE = `Usage: bun apps/mcp/scripts/verify-write.mjs [url] --allow-write --library <user|id|name> [--allow-group-write] [--purge]

  url                  endpoint or /mcp URL (default http://127.0.0.1:8787)
  --allow-write        required; acknowledges that this script writes to a library
  --library <target>   required; which library to write to: "user" for the
                       account's own library, or a group id / group name as
                       listed by zotero_libraries
  --allow-group-write  required to write to a group; without it a group target
                       is refused. There is no default group target: the
                       personal library stays the only one writable by default
  --purge              permanently delete this run's leftovers in cleanup
                       (default: trash them)`;

function refuse(reason) {
  console.error(`REFUSED  ${reason}`);
  console.error('');
  console.error(USAGE);
  process.exit(2);
}

let target = null;
let declaredLibrary = null;
let allowWrite = false;
let allowGroupWrite = false;
let purge = false;

for (let index = 0; index < process.argv.length - 2; index += 1) {
  const arg = process.argv[index + 2];
  if (arg === '--allow-write') {
    allowWrite = true;
  } else if (arg === '--allow-group-write') {
    allowGroupWrite = true;
  } else if (arg === '--purge') {
    purge = true;
  } else if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else if (arg === '--library') {
    const value = process.argv[index + 3] ?? '';
    index += 1;
    declaredLibrary = value.trim();
  } else if (arg.startsWith('--library=')) {
    declaredLibrary = arg.slice('--library='.length).trim();
  } else if (arg.startsWith('-')) {
    refuse(`unknown option ${arg}`);
  } else if (target === null) {
    target = arg;
  } else {
    refuse(`unexpected argument ${arg}`);
  }
}

if (!allowWrite) refuse('writes are opt-in: pass --allow-write');
if (declaredLibrary === null || declaredLibrary === '') {
  refuse('the target library must be named: pass --library user, or a group id or name');
}

/**
 * The library this endpoint serves by default is a server-side setting, so it
 * is asked for at runtime below: /health reports { library: { type, id } } to an
 * authenticated caller. It is context, not the target — every tool call this
 * script makes names its own library — so a deployment whose default is a group
 * is fine as long as the target here is named, permitted and resolvable.
 */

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
  process.exit(2);
}

const base = target ?? 'http://127.0.0.1:8787';
const mcpUrl = base.endsWith('/mcp') ? base : `${base.replace(/\/$/, '')}/mcp`;

// Ask the endpoint which library it serves by default. That answer is context:
// the target this run writes to comes from --library and is resolved against
// `zotero_libraries` below. An endpoint that cannot even report a default is an
// older or broken build, so the run stops rather than writing blind.
const healthUrl = `${base.replace(/\/mcp$/, '').replace(/\/$/, '')}/health`;
const health = await fetch(healthUrl, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
if (!health?.ok) {
  refuse(`cannot reach ${healthUrl}; refusing to write blind`);
}
const healthBody = await health.json().catch(() => null);
const defaultLibrary = healthBody?.library;
if (!defaultLibrary || typeof defaultLibrary.type !== 'string') {
  refuse('the endpoint did not report its default library (an older build?); refusing to write blind');
}
console.log(`NOTE  endpoint default library: ${defaultLibrary.type} ${defaultLibrary.id}`);

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function note(message) {
  console.log(`NOTE  ${message}`);
}

function firstLine(text) {
  return (text ?? '').split('\n').find((line) => line.trim() !== '') ?? '';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Zotero's search index lags a write, so an absence or arrival is retried. */
async function eventually(predicate, attempts = 5, delayMs = 1500) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (await predicate()) return true;
    if (attempt < attempts) await sleep(delayMs);
  }
  return false;
}

let nextId = 1;

async function rpc(method, params, { auth = true } = {}) {
  const response = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(auth ? { Authorization: `Bearer ${token}` } : {}),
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
  return { status: response.status, json, raw };
}

/**
 * The library every call after resolution names explicitly. It is set once,
 * before the first write, and stays null until then, which is why the inventory
 * call below is exempt: it is how the target gets resolved in the first place.
 */
let writeTarget = null;

async function callTool(name, args) {
  const scoped = writeTarget === null || name === 'zotero_libraries' ? args : { ...args, library: writeTarget };
  const { json } = await rpc('tools/call', { name, arguments: scoped });
  const result = json?.result;
  const text = result?.content?.find((part) => part.type === 'text')?.text ?? '';
  return { text, isError: Boolean(result?.isError), json };
}

/**
 * Reachable libraries out of `zotero_libraries`. Both a JSON body and a
 * line-oriented listing are accepted, because how the tool renders its list is
 * the tool's business; what this script needs is an id, a type, a name and the
 * permissions the key holds. Permissions may be spelled read/write/files/notes
 * or carry Zotero's own `library` flag for read.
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

function describeLibraries(entries) {
  return entries
    .map((entry) => `${entry.type || 'library'} ${entry.id || '?'}${entry.name ? ` "${entry.name}"` : ''}`)
    .join('; ');
}

/**
 * The declared target, matched against what `zotero_libraries` reports: `user`
 * (and its aliases) by type, anything else by id first and then by name,
 * case-insensitively. A miss returns null and the caller refuses — the server
 * may accept a numeric id it cannot list, but a verification script must not.
 */
function resolveLibrary(entries, wanted) {
  const needle = wanted.trim().toLowerCase();
  if (needle === 'user' || needle === 'me' || needle === 'mine' || needle === 'own') {
    return entries.find((entry) => entry.type === 'user') ?? null;
  }
  const id = needle.replace(/^groups?\//, '');
  return (
    entries.find((entry) => entry.id === id) ?? entries.find((entry) => entry.name.toLowerCase() === needle) ?? null
  );
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Keys out of a write response. The response shape is the tool's own, so this
 * prefers explicit `key` fields in JSON and falls back to any 8-character upper
 * alphanumeric token. A key is never trusted from here alone: it is confirmed by
 * reading the object back and comparing a field this script set.
 */
function keysFromText(text) {
  const found = new Set();
  const parsed = parseJson(text);
  if (parsed !== null) {
    const walk = (node) => {
      if (Array.isArray(node)) {
        for (const entry of node) walk(entry);
        return;
      }
      if (node === null || typeof node !== 'object') return;
      for (const [field, value] of Object.entries(node)) {
        if ((field === 'key' || field === 'keys') && typeof value === 'string' && /^[A-Z0-9]{8}$/.test(value)) {
          found.add(value);
        } else if (field === 'keys' && Array.isArray(value)) {
          for (const entry of value) {
            if (typeof entry === 'string' && /^[A-Z0-9]{8}$/.test(entry)) found.add(entry);
          }
        } else {
          walk(value);
        }
      }
    };
    walk(parsed);
  }
  for (const match of (text ?? '').matchAll(/\b[A-Z0-9]{8}\b/g)) found.add(match[0]);
  return [...found];
}

/** Keys of items a search returns, from the `KEY | Author (Year) | Title | type` lines. */
async function searchKeys(query) {
  const result = await callTool('zotero_search', { q: query, limit: 25 });
  if (result.isError) return [];
  const keys = [];
  for (const line of result.text.split('\n')) {
    const match = /^([A-Z0-9]{8}) \|/.exec(line.trim());
    if (match?.[1]) keys.push(match[1]);
  }
  return keys;
}

async function itemTitle(key) {
  const result = await callTool('zotero_get_item', { key });
  if (result.isError) return null;
  const record = parseJson(result.text);
  return typeof record?.title === 'string' ? record.title : null;
}

const runId = `verif${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const createdTitle = `verify-write ${runId} created`;
const updatedTitle = `verify-write ${runId} updated`;
const collectionName = `verify-write ${runId} collection`;
const collectionRenamed = `${collectionName} renamed`;

// Anything this run leaves behind, so cleanup knows what to touch.
const state = { itemKey: null, itemGone: false, collectionKey: null, collectionGone: false };

console.log(`Target: ${mcpUrl}`);
console.log(`Run id: ${runId}  (every object created here carries it; leftovers are safe to delete)`);
console.log('');

try {
  // 1. The endpoint is ours and it is authenticated.
  {
    const { status } = await rpc('tools/list', {}, { auth: false });
    check('unauthenticated request is rejected', status === 401, `HTTP ${status}`);
  }

  // 2. Handshake.
  {
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'verify-write-script', version: '0.0.1' },
    });
    check(
      'initialize returns a protocol version',
      typeof init.json?.result?.protocolVersion === 'string',
      init.json?.result?.protocolVersion,
    );
  }

  // 3. The write surface is actually there and annotated as agreed.
  const tools = (await rpc('tools/list', {})).json?.result?.tools ?? [];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const readTools = [
    'zotero_libraries',
    'zotero_search',
    'zotero_get_item',
    'zotero_citation',
    'zotero_fulltext',
    'zotero_collections',
    'zotero_tags',
  ];
  const writeTools = [
    'zotero_create_item',
    'zotero_update_item',
    'zotero_trash_item',
    'zotero_restore_item',
    'zotero_delete_item',
    'zotero_create_collection',
    'zotero_update_collection',
    'zotero_delete_collection',
  ];
  const missing = [...readTools, ...writeTools].filter((name) => !byName.has(name));

  check(
    'every documented read and write tool is listed',
    missing.length === 0,
    missing.length > 0 ? `missing: ${missing.join(', ')}` : `${tools.length} tool(s)`,
  );
  check(
    'every tool declares an object schema',
    tools.every((tool) => tool.inputSchema?.type === 'object'),
  );

  if (missing.length > 0) {
    note(
      'stopping before any write: the endpoint does not expose the expected tool set (ZOTERO_WRITE_ENABLED="false"?)',
    );
  } else {
    const annotation = (name, field) => byName.get(name)?.annotations?.[field];

    check(
      'write tools declare readOnlyHint false',
      writeTools.every((name) => annotation(name, 'readOnlyHint') === false),
    );
    check(
      'update is destructive and idempotent',
      annotation('zotero_update_item', 'destructiveHint') === true &&
        annotation('zotero_update_item', 'idempotentHint') === true,
    );
    check(
      'trash is destructive and idempotent',
      annotation('zotero_trash_item', 'destructiveHint') === true &&
        annotation('zotero_trash_item', 'idempotentHint') === true,
    );
    check('restore is not destructive', annotation('zotero_restore_item', 'destructiveHint') === false);
    check(
      'create is not destructive and not idempotent',
      annotation('zotero_create_item', 'destructiveHint') === false &&
        annotation('zotero_create_item', 'idempotentHint') === false,
    );
    check(
      'permanent delete is destructive and not idempotent',
      annotation('zotero_delete_item', 'destructiveHint') === true &&
        annotation('zotero_delete_item', 'idempotentHint') === false,
    );
    check(
      'both delete tools require a confirm argument',
      [byName.get('zotero_delete_item'), byName.get('zotero_delete_collection')].every((tool) =>
        Boolean(tool?.inputSchema?.required?.includes('confirm')),
      ),
      [byName.get('zotero_delete_item'), byName.get('zotero_delete_collection')]
        .map((tool) => `${tool?.name}: ${JSON.stringify(tool?.inputSchema?.required ?? [])}`)
        .join('; '),
    );

    // 4. Resolve the target through `zotero_libraries` before anything is
    // written. A refusal here exits before the first write, which is the only
    // reason exiting from inside the try is safe: the cleanup below has nothing
    // to undo yet.
    const listing = await callTool('zotero_libraries', {});
    const reachable = listing.isError ? [] : parseLibraries(listing.text);
    const resolved = reachable.length > 0 ? resolveLibrary(reachable, declaredLibrary) : null;

    if (!resolved) {
      refuse(
        reachable.length === 0
          ? `zotero_libraries returned no libraries (${firstLine(listing.text) || 'no text'}); refusing to write blind`
          : `"${declaredLibrary}" is not one of the libraries this key can reach (${describeLibraries(reachable)}); refusing to guess`,
      );
    }
    if (resolved.type !== 'user' && resolved.type !== 'group') {
      refuse(`zotero_libraries does not say whether "${declaredLibrary}" is a personal library or a group`);
    }
    if (resolved.type === 'group' && !allowGroupWrite) {
      refuse(
        `"${declaredLibrary}" resolves to group ${resolved.id}${resolved.name ? ` "${resolved.name}"` : ''}; ` +
          'writing to a group also needs --allow-group-write',
      );
    }

    // Every call from here names this target. `user` is the documented alias for
    // the account's own library; a group is addressed by its numeric id.
    writeTarget = resolved.type === 'group' ? resolved.id : 'user';
    const canWrite = resolved.permissions.length === 0 || resolved.permissions.includes('write');
    console.log(
      `TARGET  ${resolved.type} ${resolved.id}${resolved.name ? ` "${resolved.name}"` : ''}` +
        ` — every call below passes library: ${JSON.stringify(writeTarget)}`,
    );
    check(
      'the target library resolves through zotero_libraries and grants write',
      canWrite,
      `${describeLibraries([resolved])}${resolved.permissions.length > 0 ? '' : ' (permissions not reported)'}`,
    );
    if (!canWrite) {
      refuse(`the key holds no write permission on ${resolved.type} ${resolved.id}; this run cannot succeed`);
    }
    if (resolved.type === 'user' && allowGroupWrite) {
      note('--allow-group-write has no effect: the target is a personal library');
    }
    note(`endpoint default is ${defaultLibrary.type} ${defaultLibrary.id}; this run names its target explicitly`);

    // 5. Create. Nothing above this line wrote anything.
    const create = await callTool('zotero_create_item', {
      items: [
        {
          itemType: 'journalArticle',
          fields: {
            title: createdTitle,
            abstractNote: `Created by apps/mcp/scripts/verify-write.mjs (${runId}). Safe to delete.`,
            date: '2026',
          },
          creators: [{ creatorType: 'author', firstName: 'Verify', lastName: 'Script' }],
          tags: [{ tag: runId }],
        },
      ],
    });
    check('zotero_create_item reports success', !create.isError, firstLine(create.text));

    // Resolve the key by reading the item back: a key echoed by the response is
    // not proof that the item exists, and a title match is.
    const candidates = [...new Set([...keysFromText(create.text), ...(await searchKeys(runId))])];
    for (const candidate of candidates) {
      if ((await itemTitle(candidate)) === createdTitle) {
        state.itemKey = candidate;
        break;
      }
    }
    const itemKey = state.itemKey;
    check(
      'the created item can be read back by key',
      Boolean(itemKey),
      itemKey ?? `no candidate matched the title (tried: ${candidates.join(', ') || 'none'})`,
    );

    if (!itemKey) {
      note('stopping: without a confirmed key every later step would assert nothing');
    } else {
      // 6. Update, then confirm the update landed. The version argument is
      // deliberately omitted so the write client has to read it itself.
      const update = await callTool('zotero_update_item', {
        items: [{ key: itemKey, fields: { title: updatedTitle } }],
      });
      check('zotero_update_item reports success', !update.isError, firstLine(update.text));

      const updateLanded = await eventually(async () => (await itemTitle(itemKey)) === updatedTitle);
      check('the update is visible when the item is re-read', updateLanded, updatedTitle);

      // 7. A wrong confirm must be refused, and must not delete anything.
      const badConfirm = await callTool('zotero_delete_item', {
        keys: [itemKey],
        confirm: `not-${itemKey}`,
      });
      check('zotero_delete_item refuses a mismatched confirm', badConfirm.isError, firstLine(badConfirm.text));
      check('the refused delete left the item in place', (await itemTitle(itemKey)) === updatedTitle);

      // 8. Trash.
      const trash = await callTool('zotero_trash_item', { keys: [itemKey] });
      check('zotero_trash_item reports success', !trash.isError, firstLine(trash.text));

      const outOfSearch = await eventually(async () => !(await searchKeys(runId)).includes(itemKey));
      check('a trashed item is gone from search', outOfSearch);
      if (!outOfSearch) note(`item ${itemKey} is still selectable — check zotero_trash_item`);

      const trashedRecord = await callTool('zotero_get_item', { key: itemKey });
      if (parseJson(trashedRecord.text)?.deleted === true) {
        check('the trashed record reports deleted: true', true);
      } else {
        note('zotero_get_item exposes no deleted flag; "in the trash" is confirmed by search absence only');
      }

      // 9. Restore, and confirm it is live again with the edited title intact.
      const restore = await callTool('zotero_restore_item', { keys: [itemKey] });
      check('zotero_restore_item reports success', !restore.isError, firstLine(restore.text));

      const backInSearch = await eventually(async () => (await searchKeys(runId)).includes(itemKey));
      check('a restored item is selectable again', backInSearch);
      check('restoring preserved the updated title', (await itemTitle(itemKey)) === updatedTitle);

      // 10. Permanent delete: trash first, then delete with a matching confirm.
      // Absence from search says nothing here — a trashed item is unsearchable
      // too — so deletion is proven by the item being unreadable and
      // unrestorable, in that order.
      await callTool('zotero_trash_item', { keys: [itemKey] });
      const purgeOne = await callTool('zotero_delete_item', { keys: [itemKey], confirm: itemKey });
      check('zotero_delete_item succeeds with a matching confirm', !purgeOne.isError, firstLine(purgeOne.text));

      const unreadable = await eventually(async () => (await callTool('zotero_get_item', { key: itemKey })).isError);
      check('a permanently deleted item can no longer be read', unreadable);

      const restoreDeleted = await callTool('zotero_restore_item', { keys: [itemKey] });
      check('a permanently deleted item cannot be restored', restoreDeleted.isError, firstLine(restoreDeleted.text));

      state.itemGone = unreadable && restoreDeleted.isError;
      if (!state.itemGone) {
        note(`item ${itemKey} survived a permanent delete — it is not what the tool claims to be`);
      }
    }

    // 11. Collections: create, rename, refuse a bad confirm, delete, confirm gone.
    const createdCollection = await callTool('zotero_create_collection', { name: collectionName });
    check('zotero_create_collection reports success', !createdCollection.isError, firstLine(createdCollection.text));

    const collectionListing = async () => (await callTool('zotero_collections', {})).text;
    const collectionKeyFor = async (name) => {
      for (const line of (await collectionListing()).split('\n')) {
        const parts = line.split(' | ').map((part) => part.trim());
        if (parts.length >= 2 && /^[A-Z0-9]{8}$/.test(parts[0]) && parts[1] === name) return parts[0];
      }
      return null;
    };

    state.collectionKey = await collectionKeyFor(collectionName);
    check(
      'the created collection is listed',
      Boolean(state.collectionKey),
      state.collectionKey ?? 'not in the listing — a library with more than 100 collections can hide it',
    );

    if (state.collectionKey) {
      const collectionKey = state.collectionKey;

      const rename = await callTool('zotero_update_collection', { key: collectionKey, name: collectionRenamed });
      check('zotero_update_collection reports success', !rename.isError, firstLine(rename.text));
      check('the rename is visible in the listing', (await collectionKeyFor(collectionRenamed)) === collectionKey);

      const badCollectionConfirm = await callTool('zotero_delete_collection', {
        key: collectionKey,
        confirm: `not-${collectionKey}`,
      });
      check(
        'zotero_delete_collection refuses a mismatched confirm',
        badCollectionConfirm.isError,
        firstLine(badCollectionConfirm.text),
      );
      check(
        'the refused delete left the collection in place',
        (await collectionKeyFor(collectionRenamed)) === collectionKey,
      );

      const dropCollection = await callTool('zotero_delete_collection', {
        key: collectionKey,
        confirm: collectionKey,
      });
      check(
        'zotero_delete_collection succeeds with a matching confirm',
        !dropCollection.isError,
        firstLine(dropCollection.text),
      );

      const collectionGone = await eventually(async () => (await collectionKeyFor(collectionRenamed)) === null);
      check('the deleted collection is gone from the listing', collectionGone);
      state.collectionGone = collectionGone;
    }
  }
} finally {
  // Cleanup runs even when a check threw. It changes nothing that a check
  // already reported: it only removes what this run created and did not.
  try {
    if (state.itemKey && !state.itemGone) {
      if (purge) {
        const cleanup = await callTool('zotero_delete_item', { keys: [state.itemKey], confirm: state.itemKey });
        if (cleanup.isError) {
          await callTool('zotero_trash_item', { keys: [state.itemKey] });
          note(`could not permanently delete ${state.itemKey}; it is trashed and can be restored`);
        } else {
          note(`leftover item ${state.itemKey} permanently deleted`);
        }
      } else {
        await callTool('zotero_trash_item', { keys: [state.itemKey] });
        note(`leftover item ${state.itemKey} trashed (restore it, or delete it permanently by hand; run id ${runId})`);
      }
    }
    if (state.collectionKey && !state.collectionGone) {
      await callTool('zotero_delete_collection', { key: state.collectionKey, confirm: state.collectionKey });
      note(`leftover collection ${state.collectionKey} deleted`);
    }
  } catch (cleanupFailure) {
    note(
      `cleanup did not finish: ${cleanupFailure instanceof Error ? cleanupFailure.message : String(cleanupFailure)}`,
    );
    note(`anything left behind carries the run id ${runId}`);
  }
}

console.log('');
console.log(failed === 0 ? 'All checks passed.' : `${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
