#!/usr/bin/env node
/**
 * End-to-end verification of the write surface over real HTTP.
 *
 *   node scripts/verify-write.mjs --allow-write --library user
 *   node scripts/verify-write.mjs http://127.0.0.1:8787 --allow-write --library user
 *
 * This script MUTATES a real Zotero library. It therefore refuses to start
 * unless it is explicitly told to write (`--allow-write`) and told that the
 * target is a personal library (`--library user`), and it then asks the running
 * endpoint which library it actually serves, refusing unless the answer is
 * `user`. There is no override for a group library: writes there change records
 * other people share.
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

const USAGE = `Usage: node scripts/verify-write.mjs [url] --allow-write --library user [--purge]

  url        endpoint or /mcp URL (default http://127.0.0.1:8787)
  --allow-write   required; acknowledges that this script writes to the library
  --library user  required; asserts the target is a personal library, never a group
  --purge         permanently delete this run's leftovers in cleanup (default: trash them)`;

function refuse(reason) {
  console.error(`REFUSED  ${reason}`);
  console.error('');
  console.error(USAGE);
  process.exit(2);
}

let target = null;
let declaredLibrary = null;
let allowWrite = false;
let purge = false;

for (let index = 0; index < process.argv.length - 2; index += 1) {
  const arg = process.argv[index + 2];
  if (arg === '--allow-write') {
    allowWrite = true;
  } else if (arg === '--purge') {
    purge = true;
  } else if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else if (arg === '--library') {
    const value = process.argv[index + 3] ?? '';
    index += 1;
    declaredLibrary = value.trim().toLowerCase();
  } else if (arg.startsWith('--library=')) {
    declaredLibrary = arg.slice('--library='.length).trim().toLowerCase();
  } else if (arg.startsWith('-')) {
    refuse(`unknown option ${arg}`);
  } else if (target === null) {
    target = arg;
  } else {
    refuse(`unexpected argument ${arg}`);
  }
}

if (!allowWrite) refuse('writes are opt-in: pass --allow-write');
if (declaredLibrary !== 'user') {
  refuse(`this script only writes to a personal library: pass --library user (got ${declaredLibrary ?? 'neither'})`);
}

/**
 * The library the endpoint actually serves is a server-side setting, so it is
 * asked for at runtime below: /health reports { library: { type, id } } to an
 * authenticated caller. A static read of wrangler.jsonc is not evidence —
 * `wrangler dev --var` and a deployed secret both override it at runtime.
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

// Ask the endpoint which library it serves. This is the only trustworthy
// evidence, and the run stops unless the answer is a personal library.
const healthUrl = `${base.replace(/\/mcp$/, '').replace(/\/$/, '')}/health`;
const health = await fetch(healthUrl, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
if (!health?.ok) {
  refuse(`cannot confirm which library ${healthUrl} serves; refusing to write blind`);
}
const healthBody = await health.json().catch(() => null);
const library = healthBody?.library;
if (!library || typeof library.type !== 'string') {
  refuse('the endpoint did not report its library (an older build?); refusing to write blind');
}
if (library.type.toLowerCase() !== 'user') {
  refuse(
    `the endpoint serves the ${library.type} library ${library.id}; writes are only allowed against a personal library`,
  );
}
console.log(`NOTE  endpoint library: ${library.type} ${library.id}`);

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

async function callTool(name, args) {
  const { json } = await rpc('tools/call', { name, arguments: args });
  const result = json?.result;
  const text = result?.content?.find((part) => part.type === 'text')?.text ?? '';
  return { text, isError: Boolean(result?.isError), json };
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

    // 4. Create. Nothing above this line wrote anything.
    const create = await callTool('zotero_create_item', {
      items: [
        {
          itemType: 'journalArticle',
          fields: {
            title: createdTitle,
            abstractNote: `Created by scripts/verify-write.mjs (${runId}). Safe to delete.`,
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
      // 5. Update, then confirm the update landed. The version argument is
      // deliberately omitted so the write client has to read it itself.
      const update = await callTool('zotero_update_item', {
        items: [{ key: itemKey, fields: { title: updatedTitle } }],
      });
      check('zotero_update_item reports success', !update.isError, firstLine(update.text));

      const updateLanded = await eventually(async () => (await itemTitle(itemKey)) === updatedTitle);
      check('the update is visible when the item is re-read', updateLanded, updatedTitle);

      // 6. A wrong confirm must be refused, and must not delete anything.
      const badConfirm = await callTool('zotero_delete_item', {
        keys: [itemKey],
        confirm: `not-${itemKey}`,
      });
      check('zotero_delete_item refuses a mismatched confirm', badConfirm.isError, firstLine(badConfirm.text));
      check('the refused delete left the item in place', (await itemTitle(itemKey)) === updatedTitle);

      // 7. Trash.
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

      // 8. Restore, and confirm it is live again with the edited title intact.
      const restore = await callTool('zotero_restore_item', { keys: [itemKey] });
      check('zotero_restore_item reports success', !restore.isError, firstLine(restore.text));

      const backInSearch = await eventually(async () => (await searchKeys(runId)).includes(itemKey));
      check('a restored item is selectable again', backInSearch);
      check('restoring preserved the updated title', (await itemTitle(itemKey)) === updatedTitle);

      // 9. Permanent delete: trash first, then delete with a matching confirm.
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

    // 10. Collections: create, rename, refuse a bad confirm, delete, confirm gone.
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
