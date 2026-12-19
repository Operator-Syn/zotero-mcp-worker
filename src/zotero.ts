/**
 * Zotero Web API client. GET requests only — this server never writes.
 * Docs: https://www.zotero.org/support/dev/web_api/v3/basics
 */

const API_ORIGIN = 'https://api.zotero.org';
const API_VERSION = '3';

export class ZoteroError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(`Zotero API ${status}: ${detail}`);
    this.name = 'ZoteroError';
    this.status = status;
    this.detail = detail;
  }
}

export interface ZoteroResponse<T> {
  data: T;
  total: number | null;
}

/** `/groups/<id>` or `/users/<id>`, validated so a typo fails loudly. */
export function libraryPrefix(env: Env): string {
  const type = (env.ZOTERO_LIBRARY_TYPE ?? '').trim().toLowerCase();
  const id = (env.ZOTERO_LIBRARY_ID ?? '').trim();

  if (type !== 'group' && type !== 'user') {
    throw new Error(`ZOTERO_LIBRARY_TYPE must be "group" or "user" (got "${env.ZOTERO_LIBRARY_TYPE ?? ''}")`);
  }
  if (!/^\d+$/.test(id)) {
    throw new Error(`ZOTERO_LIBRARY_ID must be a numeric id (got "${env.ZOTERO_LIBRARY_ID ?? ''}")`);
  }
  return `/${type}s/${id}`;
}

/**
 * GET a Zotero resource, returning the parsed body plus the Total-Results
 * header (null when the endpoint does not report one).
 */
export async function zget<T>(
  env: Env,
  path: string,
  params: Record<string, string | number | undefined> = {},
  signal?: AbortSignal,
): Promise<ZoteroResponse<T>> {
  if (!env.ZOTERO_API_KEY) {
    throw new Error('ZOTERO_API_KEY is not configured on this Worker');
  }

  const url = new URL(API_ORIGIN + libraryPrefix(env) + path);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(name, String(value));
  }

  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: {
      'Zotero-API-Version': API_VERSION,
      'Zotero-API-Key': env.ZOTERO_API_KEY,
      Accept: 'application/json',
    },
    signal: signal ?? null,
  });

  const totalHeader = response.headers.get('Total-Results');
  const total = totalHeader === null ? null : Number(totalHeader);

  if (!response.ok) {
    const body = await response.text();
    throw new ZoteroError(response.status, body.slice(0, 400));
  }

  const data = (await response.json()) as T;
  return { data, total: Number.isFinite(total) ? total : null };
}

/** Zotero API hides the user's own id behind `0` on the *local* API only; the Web API needs the real one. */
export async function resolveUserId(env: Env, signal?: AbortSignal): Promise<number> {
  const response = await fetch(`${API_ORIGIN}/keys/current`, {
    headers: { 'Zotero-API-Version': API_VERSION, 'Zotero-API-Key': env.ZOTERO_API_KEY },
    signal: signal ?? null,
  });
  if (!response.ok) throw new ZoteroError(response.status, (await response.text()).slice(0, 400));
  const key = (await response.json()) as { userID?: number };
  if (typeof key.userID !== 'number') throw new Error('Zotero did not report a userID for this key');
  return key.userID;
}
