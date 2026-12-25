/**
 * Download links for the PDF copies in R2 (issue #90).
 *
 * `zotero_download_pdf` hands the client a URL for clients that will not pass an embedded file to the model. The URL
 * is `/files/<token>`: 256 random bits behind `zmcpf_`, whose SHA-256 names one tenant's one object in `file_links` for
 * `FILE_LINK_TTL_MS`. It is a bearer, so anyone holding the URL reads that one file until it ends and nothing else, and
 * it is never logged. A link that cannot be made never fails the download: the copy is already stored and the caller
 * still has the embedded and text paths.
 */

import { FILE_LINK_TTL_MS, FileLinksRepository } from '@zmcp/core';
import { type McpHost, readCopy, tenantNamespace, tenantPrefix } from '@zmcp/mcp-core';
import { sha256Hex } from './principal';

const FILE_LINK_PREFIX = 'zmcpf_';
const FILE_LINK_TOKEN = /^zmcpf_[A-Za-z0-9_-]{43}$/;
const ROUTE = '/files/';

export interface MadeLink {
  url: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** Make a link to one stored object of one tenant. Null, logged, when it cannot be made. */
export async function createFileLink(
  env: Pick<Env, 'DB' | 'MCP_RESOURCE'>,
  tenantId: string,
  objectKey: string,
  filename: string,
  now: number = Date.now(),
): Promise<MadeLink | null> {
  try {
    const token = `${FILE_LINK_PREFIX}${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const expiresAt = await new FileLinksRepository(env.DB).create({
      tokenHash: await sha256Hex(token),
      tenantId,
      objectKey,
      filename,
      now,
    });
    return { url: new URL(`${ROUTE}${token}`, new URL(env.MCP_RESOURCE).origin).toString(), expiresAt };
  } catch (failure) {
    console.error('file link: could not make one', failure);
    return null;
  }
}

/** The minutes a link lives, for the sentence that tells the client. */
export const FILE_LINK_MINUTES = FILE_LINK_TTL_MS / 60_000;

/**
 * What the hosted Worker hands `@zmcp/mcp-core` so `zotero_download_pdf` can attach a link: a tenant's link, made
 * against this Worker's own `file_links` table. The core never learns that table exists. A single-tenant request
 * is not given this host, so it makes none.
 */
export function fileLinkHost(env: Pick<Env, 'DB' | 'MCP_RESOURCE'>): McpHost {
  return {
    async createDownloadLink({ tenantId, objectKey, filename }) {
      const made = await createFileLink(env, tenantId, objectKey, filename);
      return made === null ? null : { url: made.url, validMinutes: FILE_LINK_MINUTES };
    },
  };
}

function gone(): Response {
  return new Response('Not found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** `attachment; filename="<ascii>"; filename*=UTF-8''<encoded>`, with nothing a header could be split by. */
function disposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\;]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * `GET /files/<token>`. Unknown, malformed, expired, deleted and out-of-namespace are all one `404`, so the route says
 * nothing about which. The object must sit under the namespace of the tenant the link names, and is read through
 * `readCopy`, so a copy past its retention window is deleted, not served.
 */
export async function handleFileLink(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') {
    return new Response('Method not allowed', {
      status: 405,
      headers: { allow: 'GET', 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const token = new URL(request.url).pathname.slice(ROUTE.length);
  if (!FILE_LINK_TOKEN.test(token)) return gone();

  let link: Awaited<ReturnType<FileLinksRepository['find']>>;
  try {
    link = await new FileLinksRepository(env.DB).find(await sha256Hex(token), Date.now());
  } catch (failure) {
    console.error('file link: lookup failed', failure);
    return new Response('Try again', {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '5' },
    });
  }
  if (link === null) return gone();
  if (!link.objectKey.startsWith(tenantPrefix(tenantNamespace(link.tenantId)))) return gone();

  if ((await readCopy(env.PDF_BUCKET, link.objectKey)) === null) return gone();
  const object = await env.PDF_BUCKET.get(link.objectKey);
  if (object === null) return gone();

  return new Response(object.body, {
    headers: {
      'content-type': 'application/pdf',
      'content-length': String(object.size),
      'content-disposition': disposition(link.filename),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

export const FILE_LINK_ROUTE = ROUTE;
