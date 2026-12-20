#!/usr/bin/env bun
/**
 * Create and send one donation invoice through PayPal's Invoicing v2 API.
 *
 *   bun apps/mcp/scripts/donate.mjs \
 *     --tenant tenant-a \
 *     --email donor@example.com \
 *     --amount 10.00
 *
 * This is the sending side of the tenant reference the webhook reads. The
 * payload comes from `@zmcp/core`'s `donationInvoice`, which puts
 * `eisora-tenant:<id>` in both `detail.reference` and `detail.memo`; an invoice
 * without it is a donation that grants nothing.
 *
 * Run it from the repository root: `@zmcp/core` resolves to this workspace only
 * through the root `node_modules`.
 *
 * `--mark-paid` records an external CASH payment so a sandbox delivery can reach
 * the webhook. It refuses to run unless the base is the sandbox host, so it can
 * never record a fake payment against live money.
 *
 * The access token is minted with a form-encoded client-credentials request and
 * never printed. Failures report the HTTP status plus PayPal's `name`,
 * `message` and `debug_id`, never a stack trace.
 *
 * Exit codes: 0 success or --help, 2 refused, 1 unexpected failure.
 */

import { donationInvoice, TENANT_REFERENCE_PREFIX } from '@zmcp/core';

const SANDBOX_HOST = 'api-m.sandbox.paypal.com';
const LIVE_HOST = 'api-m.paypal.com';
const TENANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const REQUEST_TIMEOUT_MS = 30_000;

export const USAGE = `Usage: bun apps/mcp/scripts/donate.mjs --tenant <id> --email <address> --amount <decimal> [options]

Create a PayPal donation invoice that names the tenant in detail.reference and
detail.memo as ${TENANT_REFERENCE_PREFIX}<id>, then send it to the donor.

Run from the repository root, where @zmcp/core resolves to this workspace.

Required:
  --tenant <id>           1-64 chars of [A-Za-z0-9_-], starting alphanumeric
  --email <address>       the donor's account address; the invoice goes here
  --amount <decimal>      a positive plain decimal with at most two fractional
                          digits, e.g. 10 or 10.00. Never a number or exponent.

Options:
  --invoice-number <s>    detail.invoice_number (default: EISORA-<epoch seconds>)
  --mark-paid             TEST ONLY: record an external CASH payment after
                          sending, so a sandbox event reaches the webhook. Refused
                          unless PAYPAL_API_BASE is https://${SANDBOX_HOST}
  -h, --help              show this help and exit

Environment:
  PAYPAL_CLIENT_ID        required; PayPal REST app client id
  PAYPAL_CLIENT_SECRET    required; PayPal REST app secret
  PAYPAL_API_BASE         required; https://${SANDBOX_HOST} or
                          https://${LIVE_HOST}

What it prints, in order: the base URL and whether it is sandbox or live, the
tenant and reference, the invoice id taken from the create response's self link,
and the payer URL. The invoice id is never read from a top-level id: PayPal does
not send one.

Exit codes: 0 success or --help, 2 refused, 1 unexpected failure.`;

/** Every expected refusal is one of these: one line, no stack trace. */
class Refusal extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'Refusal';
  }
}

/**
 * @typedef {object} DonateOptions
 * @property {string[]} [argv]
 * @property {Record<string, string | undefined>} [env]
 * @property {(input: string, init?: object) => Promise<Response>} [fetchImpl]
 * @property {() => string} [now]
 */

/**
 * @typedef {object} DonateResult
 * @property {number} exitCode
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @param {string[]} argv
 * @returns {{help: boolean, markPaid: boolean, tenant?: string, email?: string,
 *   amount?: string, invoiceNumber?: string}}
 */
function parseArgs(argv) {
  const options = { help: false, markPaid: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Refusal(`${arg} needs a value`);
      index += 1;
      return next;
    };
    switch (arg) {
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '--mark-paid':
        options.markPaid = true;
        break;
      case '--tenant':
        options.tenant = value();
        break;
      case '--email':
        options.email = value();
        break;
      case '--amount':
        options.amount = value();
        break;
      case '--invoice-number':
        options.invoiceNumber = value();
        break;
      default:
        throw new Refusal(`unknown option ${arg} (run with --help)`);
    }
  }
  return options;
}

/** @param {string | undefined} value @param {string} flag @returns {string} */
function required(value, flag) {
  if (value === undefined || value.trim() === '') throw new Refusal(`${flag} is required`);
  return value.trim();
}

/**
 * The configured base decides sandbox versus live, and only those two hosts are
 * accepted: a typo must not read as a sandbox and make `--mark-paid` look safe.
 *
 * @param {string | undefined} raw
 * @returns {{base: string, live: boolean}}
 */
function readBase(raw) {
  if (raw === undefined || raw.trim() === '') throw new Refusal('PAYPAL_API_BASE is not set');
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Refusal('PAYPAL_API_BASE is not a URL');
  }
  if (url.protocol !== 'https:') throw new Refusal('PAYPAL_API_BASE must use https');
  if (url.hostname === LIVE_HOST) return { base: url.origin, live: true };
  if (url.hostname === SANDBOX_HOST) return { base: url.origin, live: false };
  throw new Refusal(`PAYPAL_API_BASE must be https://${SANDBOX_HOST} or https://${LIVE_HOST}`);
}

/** @param {Record<string, string | undefined>} env @param {string} name @returns {string} */
function requireEnv(env, name) {
  const value = env[name];
  if (typeof value !== 'string' || value.trim() === '') throw new Refusal(`${name} is not set`);
  return value;
}

/**
 * One request with a deadline. The URL never carries a credential: the client
 * id and secret travel in the Basic header and the access token in a bearer.
 *
 * @param {(input: string, init?: object) => Promise<Response>} fetchImpl
 * @param {string} url
 * @param {object} init
 * @returns {Promise<Response>}
 */
async function request(fetchImpl, url, init) {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw new Refusal(`could not reach PayPal at ${new URL(url).pathname} (network error)`);
  }
}

/**
 * PayPal's error shape, summarised: status first, then the identifiers that
 * make a support request possible. The body is never dumped.
 *
 * @param {Response} response
 * @param {string} action
 * @returns {Promise<Refusal>}
 */
async function paypalFailure(response, action) {
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const details = [];
  for (const field of ['name', 'message', 'debug_id', 'error', 'error_description']) {
    const value = body !== null && typeof body === 'object' ? body[field] : undefined;
    if (typeof value === 'string' && value !== '') details.push(`${field}=${value}`);
  }
  return new Refusal(
    `${action} failed with HTTP ${response.status}${details.length === 0 ? '' : `: ${details.join(' ')}`}`,
  );
}

/**
 * @param {Response} response
 * @param {string} action
 * @returns {Promise<Record<string, unknown>>}
 */
async function jsonObject(response, action) {
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Refusal(`${action} returned a response that is not JSON (HTTP ${response.status})`);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new Refusal(`${action} returned a JSON value that is not an object (HTTP ${response.status})`);
  }
  return body;
}

/** @param {Record<string, unknown>} body */
function linksOf(body) {
  if (body === null || typeof body !== 'object') return [];
  const links = body.links;
  if (Array.isArray(links)) return links.filter((link) => link !== null && typeof link === 'object');
  // Measured against the sandbox: create and send answer a single link object,
  // {"rel":"self","href":...}, not the `links` array the reference describes.
  return typeof body.rel === 'string' ? [body] : [];
}

/**
 * The invoice id lives only in the self link, and the response may carry it as a bare
 * link object rather than inside a `links` array (measured). PayPal's create response has no
 * top-level id, and reading one would fail on every real invoice.
 *
 * @param {Record<string, unknown>} body
 * @returns {string}
 */
function invoiceIdFrom(body) {
  const self = linksOf(body).find((link) => link.rel === 'self');
  const href = typeof self?.href === 'string' ? self.href : null;
  if (href === null) throw new Refusal('create answered without a self link; no invoice id to send');

  let path = href;
  try {
    path = new URL(href).pathname;
  } catch {
    // A relative self link is still a path; the last segment is the id.
  }
  const id = path.split('/').filter(Boolean).pop();
  if (id === undefined) throw new Refusal('the self link carried no invoice id');
  return decodeURIComponent(id);
}

/**
 * The donor-facing URL. PayPal reports it as `detail.metadata.recipient_view_url`;
 * a `payer-view` link is accepted too because older responses carried one.
 *
 * @param {Record<string, unknown>} body
 * @returns {string | null}
 */
function payerUrlFrom(body) {
  const detail = body.detail;
  const metadata = detail !== null && typeof detail === 'object' ? detail.metadata : undefined;
  const view = metadata !== null && typeof metadata === 'object' ? metadata.recipient_view_url : undefined;
  if (typeof view === 'string' && view !== '') return view;

  const link = linksOf(body).find((entry) => entry.rel === 'payer-view' || entry.rel === 'payer_view');
  return typeof link?.href === 'string' && link.href !== '' ? link.href : null;
}

/** @param {Record<string, string | undefined>} env @param {string} base @param {object} fetchImpl */
async function accessToken(env, base, fetchImpl) {
  const clientId = requireEnv(env, 'PAYPAL_CLIENT_ID');
  const clientSecret = requireEnv(env, 'PAYPAL_CLIENT_SECRET');

  const response = await request(fetchImpl, `${base}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    // PayPal rejects a JSON body with 400 invalid_client. Measured.
    body: 'grant_type=client_credentials',
  });
  if (!response.ok) throw await paypalFailure(response, 'OAuth2 token request');

  const body = await jsonObject(response, 'OAuth2 token request');
  if (typeof body.access_token !== 'string' || body.access_token === '') {
    throw new Refusal('OAuth2 token response carried no access_token');
  }
  return body.access_token;
}

/**
 * @param {DonateOptions} [options]
 * @returns {Promise<DonateResult>}
 */
export async function runDonate(options = {}) {
  const argv = options.argv ?? [];
  const env = options.env ?? {};
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => new Date().toISOString());

  /** @type {string[]} */
  const lines = [];
  const output = () => (lines.length === 0 ? '' : `${lines.join('\n')}\n`);

  try {
    const parsed = parseArgs(argv);
    if (parsed.help) return { exitCode: 0, stdout: `${USAGE}\n`, stderr: '' };

    const tenant = required(parsed.tenant, '--tenant');
    if (!TENANT_PATTERN.test(tenant)) {
      throw new Refusal('--tenant must be 1-64 characters of [A-Za-z0-9_-] and start with a letter or digit');
    }
    const email = required(parsed.email, '--email');
    const amount = required(parsed.amount, '--amount');
    const invoiceNumber = parsed.invoiceNumber ?? `EISORA-${Math.floor(Date.now() / 1000)}`;
    if (invoiceNumber.trim() === '' || invoiceNumber.length > 25) {
      throw new Refusal('--invoice-number must be 1-25 characters');
    }

    const { base, live } = readBase(env.PAYPAL_API_BASE);
    if (parsed.markPaid && live) {
      throw new Refusal('--mark-paid is sandbox-only; it refuses to record a payment against live PayPal');
    }

    lines.push(`Base: ${base} (${live ? 'live' : 'sandbox'})`);
    lines.push(`Tenant: ${tenant}`);
    lines.push(`Reference: ${TENANT_REFERENCE_PREFIX}${tenant}`);

    let payload;
    try {
      payload = donationInvoice({ tenantId: tenant, amount, email, invoiceNumber });
    } catch (error) {
      throw new Refusal(error instanceof Error ? error.message : '--amount is not a valid decimal');
    }

    const token = await accessToken(env, base, fetchImpl);
    const authorization = { Authorization: `Bearer ${token}` };
    const created = await request(fetchImpl, `${base}/v2/invoicing/invoices`, {
      method: 'POST',
      headers: { ...authorization, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!created.ok) throw await paypalFailure(created, 'create invoice');
    const createdBody = await jsonObject(created, 'create invoice');
    const invoiceId = invoiceIdFrom(createdBody);
    const sent = await request(fetchImpl, `${base}/v2/invoicing/invoices/${encodeURIComponent(invoiceId)}/send`, {
      method: 'POST',
      headers: { ...authorization, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ send_to_recipient: true, send_to_invoicer: false }),
    });
    if (!sent.ok) throw await paypalFailure(sent, 'send invoice');

    lines.push(`Invoice id: ${invoiceId}`);

    // The donor's link is not on the create or send response: create answers a self link
    // and send answers a bare payer-view link, neither carrying `detail.metadata`. Reading
    // the invoice back is the only reliable source (measured), so an absent link falls
    // through to it rather than printing "(not returned by PayPal)".
    let payerUrl = payerUrlFrom(createdBody);
    if (payerUrl === null) {
      const fetched = await request(fetchImpl, `${base}/v2/invoicing/invoices/${encodeURIComponent(invoiceId)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (fetched.ok) payerUrl = payerUrlFrom(await jsonObject(fetched, 'invoice read-back'));
    }
    lines.push(`Payer URL: ${payerUrl ?? '(PayPal returned none; the invoice exists and is sent)'}`);

    if (parsed.markPaid) {
      const paidOn = now().slice(0, 10);
      const paid = await request(fetchImpl, `${base}/v2/invoicing/invoices/${encodeURIComponent(invoiceId)}/payments`, {
        method: 'POST',
        headers: { ...authorization, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          method: 'CASH',
          amount: { currency_code: 'USD', value: amount },
          date: paidOn,
        }),
      });
      if (!paid.ok) throw await paypalFailure(paid, 'record payment');
      lines.push(`Marked paid: ${paidOn} (sandbox external payment)`);
    }

    return { exitCode: 0, stdout: output(), stderr: '' };
  } catch (error) {
    if (error instanceof Refusal) {
      return { exitCode: 2, stdout: output(), stderr: `donate: ${error.message}\n` };
    }
    return { exitCode: 1, stdout: output(), stderr: 'donate: unexpected failure; check PayPal before retrying.\n' };
  }
}

if (typeof Bun !== 'undefined' && import.meta.main) {
  const result = await runDonate({ argv: process.argv.slice(2), env: process.env });
  if (result.stdout !== '') process.stdout.write(result.stdout);
  if (result.stderr !== '') process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
