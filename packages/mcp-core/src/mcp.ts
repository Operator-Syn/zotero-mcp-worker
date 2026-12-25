/**
 * MCP over Streamable HTTP, stateless and dual-era.
 *
 * - Modern (2026-07-28): no handshake. Version, client info and capabilities
 *   travel in each request's `_meta`; the server answers `server/discover` and
 *   validates the mirrored `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name`
 *   headers against the body.
 * - Legacy (2025-11-25 and earlier): `initialize` handshake, no per-request
 *   metadata required. Serving both lets either kind of client work against the
 *   same endpoint.
 *
 * No sessions are minted and no server-initiated stream is opened.
 * Specs:
 *   https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
 *   https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
 *   https://modelcontextprotocol.io/specification/2026-07-28/server/discover
 */

import { MAX_ITEM_KEYS } from './batch';
import type { McpCoreEnv, McpHost } from './env';
import { findTool, pacingNoteOf, toolCatalog } from './tools';
import { singleTenantAccess, type ZoteroAccess } from './zotero';

export const SERVER_INFO = { name: 'zotero-mcp', version: '0.1.0' } as const;

const MODERN_PROTOCOLS = ['2026-07-28'] as const;
const LEGACY_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const SUPPORTED_PROTOCOLS = [...MODERN_PROTOCOLS, ...LEGACY_PROTOCOLS] as const;

/**
 * The longest JSON-RPC batch one POST may carry. A batch dispatches every entry,
 * one after another, so an unbounded one is an unbounded number of tool runs in a
 * single request. The tenant gate charges per `tools/call`, which prices a batch
 * correctly; this bound keeps the cost of pricing it, and the time one request
 * may hold the Worker, small. The gate reads it too, so a batch refused here is
 * never charged there.
 */
export const MAX_BATCH = 20;

/** Per-request metadata keys (2026-07-28). */
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

const INSTRUCTIONS = [
  'Read and write access to a Zotero library through the Zotero Web API.',
  '',
  'Reading: zotero_search returns stable item keys; zotero_get_item gives a full record; zotero_list_children lists an',
  "item's attachments and notes; zotero_get_note reads a note's text; zotero_get_annotations reads a PDF attachment's",
  "highlights; zotero_download_pdf stores a copy of a PDF attachment in the server's own storage and returns its object key, or with inline:true also attaches a small file;",
  'zotero_pdf_pages renders up to 5 pages of a PDF attachment to PNGs in that same storage and returns their keys, sizes and',
  'pixel dimensions, or with inline:true also attaches the pages as images (a size budget applies) so figures and tables can be read;',
  'zotero_citation renders a bibliography entry; zotero_fulltext returns the whole indexed PDF text by default, and',
  'maxChars/offset take a shorter window when that is what is wanted; zotero_collections and zotero_tags scope a search.',
  `Several items at once: zotero_list_children takes itemKeys and zotero_get_annotations takes attachmentKeys, up to ${MAX_ITEM_KEYS} keys`,
  'per call, instead of one call per key; a key that fails is reported beside the ones that worked. zotero_search reports its',
  "total and, when more remain, the `start` offset of the next page; its tag filter also finds a tag set on an item's notes,",
  'attachments or annotations, and hasNotes / hasAnnotations keep only items that have them. Zotero may answer 429 or ask for a',
  'wait; the error says how many seconds, so wait that long instead of retrying at once.',
  'Never invent a citation: render it with zotero_citation from the record.',
  '',
  'Writing: zotero_create_item and zotero_update_item take up to 50 objects per call; zotero_trash_item is the normal',
  'removal and zotero_restore_item undoes it; zotero_delete_item is PERMANENT and unrecoverable, and refuses unless its',
  'confirm argument matches the key list exactly. Collection create/update/delete work the same way.',
  'Every write is versioned: an update with an explicit version fails rather than overwriting a concurrent edit.',
].join(' ');

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

type JsonRpcId = string | number | null;

interface Outcome {
  /** null for notifications, which get 202 and no body. */
  payload: unknown | null;
  status: number;
}

const COMPLETE: Outcome = { payload: null, status: 202 };

function result(id: JsonRpcId, value: unknown, status = 200): Outcome {
  return { payload: { jsonrpc: '2.0', id, result: value }, status };
}

function error(id: JsonRpcId, code: number, message: string, status: number, data?: unknown): Outcome {
  return {
    payload: { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } },
    status,
  };
}

/** A batch entry refused because the host could not renew the render admission before it. */
const LEASE_REFUSED_MESSAGE =
  'Render lease renewal failed before this entry; nothing was dispatched. Retry after 1 second.';

function leaseRefused(message: JsonRpcRequest): Outcome {
  if (!('id' in message)) return COMPLETE;
  return error((message.id ?? null) as JsonRpcId, -32000, LEASE_REFUSED_MESSAGE, 503, {
    code: 'render_concurrency',
    retryAfter: 1,
  });
}

function isRequest(value: unknown): value is JsonRpcRequest {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.jsonrpc === '2.0' && typeof candidate.method === 'string';
}

function metaOf(message: JsonRpcRequest): Record<string, unknown> | null {
  const meta = message.params?._meta;
  return typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>) : null;
}

function bodyVersion(message: JsonRpcRequest): string | undefined {
  const version = metaOf(message)?.[META_VERSION];
  return typeof version === 'string' ? version : undefined;
}

function isModernProtocol(version: string | undefined): boolean {
  return version !== undefined && (MODERN_PROTOCOLS as readonly string[]).includes(version);
}

function textResult(text: string, isError = false): unknown {
  return { content: [{ type: 'text', text }], isError };
}

/**
 * Modern results carry an explicit completion marker. Cacheable operations
 * (discover and the list methods) must also carry `ttlMs` and `cacheScope`;
 * tool calls and pings must not.
 * https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching
 */
interface CacheHints {
  ttlMs: number;
  cacheScope: 'public' | 'private';
}

function withResultType(value: unknown, modern: boolean, cache?: CacheHints): unknown {
  if (!modern || typeof value !== 'object' || value === null) return value;
  const base = { resultType: 'complete', ...(value as Record<string, unknown>) };
  return cache === undefined ? base : { ...base, ttlMs: cache.ttlMs, cacheScope: cache.cacheScope };
}

/** The endpoint is authenticated and library-scoped, so nothing is publicly shared. */
const PRIVATE_CACHE: CacheHints = { ttlMs: 3_600_000, cacheScope: 'private' };
const LIST_CACHE: CacheHints = { ttlMs: 300_000, cacheScope: 'private' };

/** The server instructions, with the host's own pacing sentence after them when it supplies one. */
function instructionsFor(host: McpHost | undefined): string {
  const note = pacingNoteOf(host);
  return note === null ? INSTRUCTIONS : `${INSTRUCTIONS} ${note}`;
}

function discover(modern: boolean, id: JsonRpcId, host?: McpHost): Outcome {
  return result(
    id,
    withResultType(
      {
        supportedVersions: [...SUPPORTED_PROTOCOLS],
        capabilities: { tools: {} },
        _meta: { [META_SERVER_INFO]: SERVER_INFO },
        instructions: instructionsFor(host),
      },
      modern,
      PRIVATE_CACHE,
    ),
  );
}

async function dispatch(
  message: JsonRpcRequest,
  env: McpCoreEnv,
  signal: AbortSignal,
  modern: boolean,
  access?: ZoteroAccess,
  host?: McpHost,
): Promise<Outcome> {
  const isNotification = !('id' in message);
  const id = (message.id ?? null) as JsonRpcId;
  const params = message.params ?? {};

  switch (message.method) {
    case 'server/discover':
      return discover(modern, id, host);

    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      // Legacy handshake: pick the client's version if it is one we speak,
      // otherwise offer our newest legacy revision.
      const negotiated =
        (SUPPORTED_PROTOCOLS as readonly string[]).includes(requested) && !isModernProtocol(requested)
          ? requested
          : LEGACY_PROTOCOLS[0];
      return result(id, {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: instructionsFor(host),
      });
    }

    case 'ping':
      return result(id, {});

    case 'tools/list':
      return result(id, withResultType({ tools: toolCatalog(host) }, modern, LIST_CACHE));

    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const args =
        typeof params.arguments === 'object' && params.arguments !== null
          ? (params.arguments as Record<string, unknown>)
          : {};

      const tool = findTool(name);
      if (!tool) {
        return error(id, -32602, `Unknown tool: ${name || '(none given)'}`, 200);
      }

      try {
        // The deployment path supplies no access and gets the single-tenant
        // adapter. A tenant deployment passes its own per-request credential in.
        const outcome = await tool.run(env, args, signal, access ?? singleTenantAccess(env), host);
        // A tool answers with text, or with content blocks when it has to show
        // the model an image it cannot read as characters.
        const payload = typeof outcome === 'string' ? textResult(outcome) : { content: outcome, isError: false };
        return result(id, withResultType(payload, modern));
      } catch (failure) {
        const messageText = failure instanceof Error ? failure.message : String(failure);
        // A tool-level failure is a result the model reads, not a transport fault.
        return result(id, withResultType(textResult(`${tool.name} failed: ${messageText}`, true), modern));
      }
    }

    // Advertised by other servers; answered empty so probing clients do not error.
    case 'resources/list':
      return result(id, withResultType({ resources: [] }, modern, PRIVATE_CACHE));

    case 'resources/templates/list':
      return result(id, withResultType({ resourceTemplates: [] }, modern, PRIVATE_CACHE));

    case 'prompts/list':
      return result(id, withResultType({ prompts: [] }, modern, PRIVATE_CACHE));

    case 'logging/setLevel':
      return result(id, withResultType({}, modern));

    default:
      if (isNotification) return COMPLETE;
      // Modern clients require 404 for an unknown method: it distinguishes this
      // server from a legacy endpoint that does not host the modern one at all.
      return error(id, -32601, `Method not found: ${message.method}`, modern ? 404 : 200);
  }
}

function headerValue(request: Request, name: string): string | null {
  const value = request.headers.get(name);
  return value === null || value.trim() === '' ? null : value.trim();
}

/** `=?base64?...?=` sentinel used for header-unsafe names. */
function decodeHeaderValue(value: string): string {
  const sentinel = /^=\?base64\?(.*)\?=$/;
  const match = sentinel.exec(value);
  if (!match?.[1]) return value;
  try {
    return atob(match[1]);
  } catch {
    return value;
  }
}

/**
 * Modern requests mirror body fields into headers, and the server must reject a
 * mismatch: an intermediary routing on the header and a server acting on the
 * body must never be looking at two different requests.
 */
function validateModernHeaders(request: Request, message: JsonRpcRequest): Outcome | null {
  const headerVersion = headerValue(request, 'MCP-Protocol-Version');
  const metadataVersion = bodyVersion(message);

  if (headerVersion === null) {
    return error(null, -32020, 'HeaderMismatch: MCP-Protocol-Version header is required', 400);
  }
  if (metadataVersion !== undefined && metadataVersion !== headerVersion) {
    return error(
      null,
      -32020,
      `HeaderMismatch: MCP-Protocol-Version "${headerVersion}" does not match body version "${metadataVersion}"`,
      400,
    );
  }

  const headerMethod = headerValue(request, 'Mcp-Method');
  if (headerMethod === null) {
    return error(null, -32020, 'HeaderMismatch: Mcp-Method header is required', 400);
  }
  if (headerMethod !== message.method) {
    return error(
      null,
      -32020,
      `HeaderMismatch: Mcp-Method "${headerMethod}" does not match body method "${message.method}"`,
      400,
    );
  }

  if (message.method === 'tools/call') {
    const headerName = headerValue(request, 'Mcp-Name');
    const bodyName = typeof message.params?.name === 'string' ? message.params.name : null;
    if (headerName === null) {
      return error(null, -32020, 'HeaderMismatch: Mcp-Name header is required for tools/call', 400);
    }
    if (bodyName !== null && decodeHeaderValue(headerName) !== bodyName) {
      return error(
        null,
        -32020,
        `HeaderMismatch: Mcp-Name "${headerName}" does not match body value "${bodyName}"`,
        400,
      );
    }
  }

  return null;
}

/**
 * POST /mcp
 *
 * `McpHost.renewLease` is a host's optional keepalive for the render admission
 * a request holds: the loop calls it before each tool entry, so a batch of
 * sequential renders that each take up to the renderer's bound keeps its lease
 * alive past the TTL. A false return or a thrown failure fails the remaining
 * batch closed: the current and later entries are refused without dispatch.
 */
export async function handleMcpPost(
  request: Request,
  env: McpCoreEnv,
  access?: ZoteroAccess,
  host?: McpHost,
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: body is not valid JSON' } },
      { status: 400 },
    );
  }

  const batch = Array.isArray(body) ? body : [body];
  if (batch.length === 0) {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } },
      { status: 400 },
    );
  }
  if (batch.length > MAX_BATCH) {
    return Response.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: `Invalid Request: a batch holds at most ${MAX_BATCH} messages` },
      },
      { status: 400 },
    );
  }

  const messages: JsonRpcRequest[] = [];
  for (const entry of batch) {
    if (!isRequest(entry)) {
      return Response.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: expected a JSON-RPC 2.0 message' },
        },
        { status: 400 },
      );
    }
    messages.push(entry);
  }

  const primary = messages[0] as JsonRpcRequest;
  const headerVersion = headerValue(request, 'MCP-Protocol-Version');
  const requestedVersion = bodyVersion(primary) ?? headerVersion ?? undefined;

  // A version we do not implement: answer with the ones we do, so the client can
  // pick one and retry rather than falling back to an older era blindly.
  if (requestedVersion !== undefined && !(SUPPORTED_PROTOCOLS as readonly string[]).includes(requestedVersion)) {
    return Response.json(
      {
        jsonrpc: '2.0',
        id: primary.id ?? null,
        error: {
          code: -32022,
          message: 'Unsupported protocol version',
          data: { supported: [...SUPPORTED_PROTOCOLS], requested: requestedVersion },
        },
      },
      { status: 400 },
    );
  }

  const modern = isModernProtocol(requestedVersion);

  if (modern) {
    for (const message of messages) {
      const failure = validateModernHeaders(request, message);
      if (failure !== null) return Response.json(failure.payload, { status: failure.status });
    }
  }

  const outcomes: Outcome[] = [];
  let leaseLost = false;
  for (const message of messages) {
    // A request that holds a render admission refreshes it before every tool
    // entry: the entries run in sequence and one long render must not let the
    // lease expire between this entry and the next. If renewal is refused or
    // fails, stop dispatching: another tenant may already hold the slot.
    if (!leaseLost && message.method === 'tools/call' && host?.renewLease !== undefined) {
      try {
        if (!(await host.renewLease())) leaseLost = true;
      } catch {
        leaseLost = true;
      }
    }
    if (leaseLost) {
      outcomes.push(leaseRefused(message));
      continue;
    }
    outcomes.push(await dispatch(message, env, request.signal, modern, access, host));
  }

  const answers = outcomes.filter((outcome) => outcome.payload !== null);
  if (answers.length === 0) return new Response(null, { status: 202 });

  const status = answers.find((outcome) => outcome.status !== 200)?.status ?? 200;
  const payload = Array.isArray(body) ? answers.map((answer) => answer.payload) : answers[0]?.payload;
  const headers = answers.some((answer) => answer.status === 503) ? { 'Retry-After': '1' } : undefined;
  return Response.json(payload, headers === undefined ? { status } : { status, headers });
}

/** GET or DELETE on the endpoint: this transport has no stream and no session. */
export function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: 'Use POST for the MCP endpoint' }), {
    status: 405,
    headers: { Allow: 'POST', 'Content-Type': 'application/json' },
  });
}
