/**
 * The HTTP surface: a guard, a door, and the core.
 *
 * Order of work for every request, each step able to end it:
 *   1. `Host` and `Origin` (DNS rebinding) -> 403
 *   2. `GET /health` -> `{"ok":true}` (liveness only; reveals nothing, needs no credential, for container probes)
 *   3. the routes the `Authenticator` serves itself, if it has any (the OAuth discovery, registration and sign-in pages
 *      a caller needs before it has a credential); the bearer check has none
 *   4. authentication through the `Authenticator` seam -> 401, the same body for every failure and every path
 *   5. `POST /mcp` -> the body is read under a hard byte cap (413) and handed to the core's `handleMcpPost`;
 *      any other method on `/mcp` -> the core's 405; any other path -> 404
 *
 * Authentication runs before routing, so an unauthenticated caller learns nothing about which paths exist, apart from
 * the few an `Authenticator` publishes on purpose. No tool logic is here: the tools, the protocol and the Zotero client
 * are `@zmcp/mcp-core`, called as a function.
 */

import { handleMcpPost, type McpCoreEnv, methodNotAllowed, type ObjectStore } from '@zmcp/mcp-core';
import { type Authenticator, bearerAuthenticator } from './auth';
import type { Config } from './config';
import { passesHostAndOrigin } from './guard';

export const MCP_PATH = '/mcp';
/** The largest body Bun's transport will accept at all; `MAX_BODY_BYTES` is the limit that answers 413. */
export const TRANSPORT_BODY_CEILING = 2 ** 32 - 1;
export const HEALTH_PATH = '/health';

const SECURITY_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } as const;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...SECURITY_HEADERS, ...headers } });
}

/** The same answer whatever was wrong with the credential: it names neither the reason nor the expected shape. */
function unauthorized(challenge: string): Response {
  return json(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': challenge });
}

/**
 * The request body as text, or null once it passes `limit` bytes. `Content-Length` is checked first because it is
 * free, but it is the sender's word: the reader counts the bytes that actually arrive, so a missing or understated
 * header cannot stream past the cap.
 */
export async function readBounded(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await request.body?.cancel().catch(() => {});
    return null;
  }
  const body = request.body;
  if (body === null) return '';

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface HandlerDeps {
  config: Config;
  store: ObjectStore;
  /** Defaults to the bearer token in `config`. A different way of signing in (Google, `src/oauth/`) is passed here. */
  authenticator?: Authenticator;
  log?: (message: string) => void;
}

/** The bearer check for the configured token. A configuration with no token has no default: it must say how it signs in. */
function defaultAuthenticator(config: Config): Authenticator {
  if (config.token === null) {
    throw new Error(
      'this configuration accepts no static token, so an Authenticator must be passed to sign callers in',
    );
  }
  return bearerAuthenticator(config.token);
}

/** The response with the security headers it lacks added; a response that set one itself keeps its own value. */
function withDefaultHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) if (!headers.has(name)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function createHandler(deps: HandlerDeps): (request: Request) => Promise<Response> {
  const { config, store } = deps;
  const authenticator = deps.authenticator ?? defaultAuthenticator(config);
  const log = deps.log ?? ((message: string) => console.error(message));
  const coreEnv: McpCoreEnv = { ...config.core, PDF_BUCKET: store };

  return async (request) => {
    if (!passesHostAndOrigin(request, config.allowedHosts)) return json(403, { error: 'Forbidden' });

    const path = new URL(request.url).pathname;
    if (path === HEALTH_PATH && (request.method === 'GET' || request.method === 'HEAD')) return json(200, { ok: true });

    // Before authentication because these are how a caller gets a credential; a throw is not read as "not mine".
    const served = await authenticator.serve?.(request);
    if (served) return withDefaultHeaders(served);

    const decision = await authenticator.authenticate(request);
    if (!decision.allowed) return unauthorized(decision.challenge);

    if (path !== MCP_PATH) return json(404, { error: 'Not found' });
    if (request.method !== 'POST') {
      const response = methodNotAllowed();
      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
      return new Response(response.body, { status: response.status, headers });
    }

    const text = await readBounded(request, config.maxBodyBytes);
    if (text === null) return json(413, { error: `Request body is larger than ${config.maxBodyBytes} bytes` });

    try {
      // The core reads `request.json()`; give it the already-bounded text rather than the live stream.
      // The signal travels with the rebuilt request, so an aborted call cancels the core's upstream work.
      const bounded = new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body: text,
        signal: request.signal,
      });
      const response = await handleMcpPost(bounded, coreEnv);
      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      // The name only: a message from deep inside may quote an upstream URL, and the response says nothing either way.
      log(`mcp request failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      return json(500, { error: 'Internal error' });
    }
  };
}

export interface RunningServer {
  port: number;
  hostname: string;
  stop(): Promise<void>;
}

/** Listens on the configured address. `Bun.serve` is the only Bun-specific call; the handler above is plain `fetch`. */
export function listen(deps: HandlerDeps, options: { port?: number } = {}): RunningServer {
  const handler = createHandler(deps);
  const server = Bun.serve({
    hostname: deps.config.bindAddress,
    port: options.port ?? deps.config.port,
    // Not `maxBodyBytes`: Bun answers a body over this limit itself, with an empty 413 before the handler runs, which
    // would skip the guard, the token check and the documented JSON error. `readBounded` is the real limit, counting
    // bytes as they arrive and cancelling the stream; this ceiling only stops an absurd upload at the transport.
    maxRequestBodySize: TRANSPORT_BODY_CEILING,
    // A tool call can wait on Zotero and on the renderer's 90 s bound; Bun's default of 10 s would cut it off.
    idleTimeout: 120,
    fetch: handler,
    error: () => json(500, { error: 'Internal error' }),
  });
  return {
    port: server.port ?? 0,
    hostname: server.hostname ?? deps.config.bindAddress,
    stop: async () => {
      await server.stop(true);
    },
  };
}
