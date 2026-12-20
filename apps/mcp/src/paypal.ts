/**
 * The PayPal Invoicing v2 client the donate route uses, and the two readers
 * that parse what PayPal actually answers.
 *
 * `scripts/donate.mjs` imports `invoiceIdFrom` and `recipientViewUrl` from here
 * too, so the operator script and the route cannot disagree about where the
 * invoice id or the payer link lives. That shape is not the documented one:
 * create answers a bare `{"rel":"self","href":...}` link object rather than a
 * `links` array, its response carries no top-level `id`, and the payer URL only
 * comes back on a full read of the invoice. All of it was measured against the
 * sandbox.
 *
 * The OAuth2 credential travels in the `Authorization` header and the token in
 * a bearer; neither is ever put in a URL, logged, or returned. A failure carries
 * the HTTP status and PayPal's `debug_id` only, never the response body
 * wholesale.
 */

const REQUEST_TIMEOUT_MS = 30_000;

/** A PayPal call that did not produce what the caller needed. `status` is null for a network failure. */
export class PayPalError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly debugId: string | null,
  ) {
    super(message);
    this.name = 'PayPalError';
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function base(env: Env): string {
  return env.PAYPAL_API_BASE.replace(/\/+$/, '');
}

/** One request with a deadline; a network failure is a PayPal failure, not an unhandled throw. */
async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw new PayPalError(`could not reach PayPal at ${new URL(url).pathname}`, null, null);
  }
}

/** PayPal's error shape, reduced to the identifiers a support request needs. */
async function failure(response: Response, action: string): Promise<PayPalError> {
  let body: Record<string, unknown> | null = null;
  try {
    body = asRecord(await response.json());
  } catch {
    body = null;
  }
  const name = typeof body?.name === 'string' ? ` ${body.name}` : '';
  const debugId = typeof body?.debug_id === 'string' && body.debug_id !== '' ? body.debug_id : null;
  return new PayPalError(`${action} answered HTTP ${response.status}${name}`, response.status, debugId);
}

async function jsonObject(response: Response, action: string): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new PayPalError(`${action} answered a body that is not JSON`, response.status, null);
  }
  const object = asRecord(body);
  if (object === null) throw new PayPalError(`${action} answered JSON that is not an object`, response.status, null);
  return object;
}

/** Every link an answer carries, including the bare `{rel, href}` object PayPal actually sends. */
function linksOf(body: Record<string, unknown>): Record<string, unknown>[] {
  const links = body.links;
  if (Array.isArray(links)) return links.map(asRecord).filter((link) => link !== null);
  return typeof body.rel === 'string' ? [body] : [];
}

/**
 * The invoice id from the create response's self link, or null. PayPal assigns
 * the id and never sends a top-level `id`, so reading one would fail on every
 * real invoice.
 */
export function invoiceIdFrom(body: unknown): string | null {
  const record = asRecord(body);
  if (record === null) return null;
  const self = linksOf(record).find((link) => link.rel === 'self');
  const href = typeof self?.href === 'string' ? self.href : null;
  if (href === null) return null;

  let path = href;
  try {
    path = new URL(href).pathname;
  } catch {
    // A relative self link is still a path; the last segment is the id.
  }
  const id = path.split('/').filter(Boolean).pop();
  if (id === undefined) return null;
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/**
 * The donor-facing URL, or null. Fresh responses carry
 * `detail.metadata.recipient_view_url`; a wrapped `detail.invoice` is accepted
 * for the same value, and older responses carried a `payer-view` link instead.
 */
export function recipientViewUrl(body: unknown): string | null {
  const record = asRecord(body);
  if (record === null) return null;

  const detail = asRecord(record.detail);
  for (const candidate of [detail, asRecord(asRecord(detail?.invoice)?.detail)]) {
    const url = asRecord(candidate?.metadata)?.recipient_view_url;
    if (typeof url === 'string' && url !== '') return url;
  }

  const link = linksOf(record).find((entry) => entry.rel === 'payer-view' || entry.rel === 'payer_view');
  return typeof link?.href === 'string' && link.href !== '' ? link.href : null;
}

/**
 * A client-credentials token. The request is form-encoded; PayPal rejects the
 * JSON body its reference implies with `400 invalid_client` (measured).
 */
export async function accessToken(env: Env): Promise<string> {
  const response = await request(`${base(env)}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${btoa(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`)}`,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: 'grant_type=client_credentials',
  });
  if (!response.ok) throw await failure(response, 'token request');
  const body = await jsonObject(response, 'token request');
  if (typeof body.access_token !== 'string' || body.access_token === '') {
    throw new PayPalError('token response carried no access_token', response.status, null);
  }
  return body.access_token;
}

/**
 * Create a draft invoice and return PayPal's id for it.
 *
 * `token` lets one route spend one mint for create, send and read; omitted, the
 * call mints its own.
 */
export async function createInvoice(env: Env, payload: unknown, token?: string): Promise<string> {
  const authorization = `Bearer ${token ?? (await accessToken(env))}`;
  const response = await request(`${base(env)}/v2/invoicing/invoices`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw await failure(response, 'create invoice');
  const id = invoiceIdFrom(await jsonObject(response, 'create invoice'));
  if (id === null) throw new PayPalError('create invoice answered without a self link', response.status, null);
  return id;
}

/** Send the invoice to its recipient. PayPal answers an empty body on success. */
export async function sendInvoice(env: Env, invoiceId: string, token?: string): Promise<void> {
  const authorization = `Bearer ${token ?? (await accessToken(env))}`;
  const response = await request(`${base(env)}/v2/invoicing/invoices/${encodeURIComponent(invoiceId)}/send`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ send_to_recipient: true, send_to_invoicer: false }),
  });
  if (!response.ok) throw await failure(response, 'send invoice');
}

/**
 * Read an invoice back. The payer URL is not on the create or send answer, so
 * this is the only reliable source for it.
 */
export async function readInvoice(env: Env, invoiceId: string, token?: string): Promise<Record<string, unknown>> {
  const authorization = `Bearer ${token ?? (await accessToken(env))}`;
  const response = await request(`${base(env)}/v2/invoicing/invoices/${encodeURIComponent(invoiceId)}`, {
    method: 'GET',
    headers: { authorization, accept: 'application/json' },
  });
  if (!response.ok) throw await failure(response, 'read invoice');
  return jsonObject(response, 'read invoice');
}
