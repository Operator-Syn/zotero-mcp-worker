/**
 * Ko-fi donations: `POST /kofi/webhook`, which records a payment a donor made on Ko-fi (issues #278 and
 * #288). `docs/16-kofi.md` owns the reasoning.
 *
 * Ko-fi posts `application/x-www-form-urlencoded` with ONE field, `data`, a JSON string. It signs nothing:
 * `verification_token` inside that JSON is a static shared secret, compared here in constant time against
 * `KOFI_WEBHOOK_TOKEN`. The route is server-to-server, so it sits outside the bearer, tenancy and Origin
 * branches, and it touches neither PayPal nor Zotero nor a tenant: a Ko-fi payment names no account.
 *
 * This route mints nothing and sends no mail. Ko-fi cannot deliver a per-donor secret and our own mail was
 * the only way a donor got the boost, so the payment is recorded and the signed-in account later claims it
 * by email (`POST /connect/donate/claim`, `docs/16-kofi.md`). A qualifying donation with a usable address
 * is `pending` (the only claimable outcome); one without is `no_email`; anything else is `ignored:<why>`.
 *
 * Ko-fi retries until it is answered `200`, with the same `kofi_transaction_id`, and the table is the
 * mutex: `recordIfNew` decides which delivery owns a payment. Every recorded delivery answers `200`; the
 * one answer that asks Ko-fi to come back is a database that failed (`500`). A refusal that must not be
 * retried is `4xx`: a body that is not Ko-fi's, a wrong token.
 */

import { DONATION_CURRENCY, donationAmountAccepted, KofiDonationRepository, type KofiOutcome } from '@zmcp/core';
import { MAX_EVENT_BYTES } from './donations';
import { isMailAddress } from './mail';

export const KOFI_WEBHOOK_ROUTE = '/kofi/webhook';

/** The longest transaction or message id accepted: Ko-fi's are UUIDs, so this is headroom, not a limit it meets. */
const MAX_ID_LENGTH = 100;
const MAX_NAME_LENGTH = 100;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function received(outcome: string, created: boolean): Response {
  return json({ received: true, outcome, created });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

/**
 * Constant-time comparison of two secrets. Both are hashed first, so the two byte strings compared are
 * always 32 long whatever the guess was (the length of the real token is not leaked), and every byte is
 * folded into one difference with no early exit.
 */
async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(given), sha256(expected)]);
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
}

/**
 * The delivery's body, or `null` once it passes `MAX_EVENT_BYTES` (the cap `/paypal/webhook` applies, #207).
 * `Content-Length` is read first because it costs nothing, but it is the sender's word: the reader counts
 * the bytes it actually receives, so a missing or understated header cannot stream past the cap.
 */
async function boundedBody(request: Request): Promise<string | null> {
  const declaredHeader = request.headers.get('content-length');
  const declared = declaredHeader === null ? null : Number(declaredHeader);
  if (declared !== null && Number.isFinite(declared) && declared > MAX_EVENT_BYTES) {
    request.body?.cancel().catch(() => {});
    return null;
  }

  const body = request.body;
  if (body === null) return '';

  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > MAX_EVENT_BYTES) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function boundedId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_ID_LENGTH ? value : null;
}

/** Everything the route decided from the delivery, before any row exists. */
interface Delivery {
  kofiTransactionId: string;
  messageId: string;
  type: string;
  amount: string | null;
  currency: string | null;
  email: string | null;
  fromName: string | null;
  outcome: KofiOutcome;
}

/**
 * What a verified delivery is worth, and the outcome it starts in. The order is the order a person would
 * ask: is it a donation, in the one currency, for an amount a donation may be, and is there an address to
 * claim it by. Personal data is kept only for a payment that gets that far: an ignored payment keeps no
 * address and no name.
 */
function classify(fields: Record<string, unknown>, kofiTransactionId: string, messageId: string): Delivery {
  const type = typeof fields.type === 'string' ? fields.type.slice(0, 40) : 'unknown';
  const amount = typeof fields.amount === 'string' ? fields.amount.slice(0, 40) : null;
  const currency = typeof fields.currency === 'string' ? fields.currency.slice(0, 10) : null;
  const base = { kofiTransactionId, messageId, type, amount, currency, email: null, fromName: null };

  if (fields.type !== 'Donation') return { ...base, outcome: 'ignored:type' };
  if (fields.currency !== DONATION_CURRENCY) return { ...base, outcome: 'ignored:currency' };
  if (donationAmountAccepted(fields.amount) === null) return { ...base, outcome: 'ignored:amount' };

  const fromName = typeof fields.from_name === 'string' ? fields.from_name.slice(0, MAX_NAME_LENGTH) : null;
  if (!isMailAddress(fields.email)) return { ...base, fromName, outcome: 'no_email' };
  return { ...base, fromName, email: fields.email, outcome: 'pending' };
}

export async function handleKofiWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { Allow: 'POST', 'Content-Type': 'application/json' },
    });
  }

  // Closed before anything is read: an unset or empty secret must never make "no token" a match.
  const expected = env.KOFI_WEBHOOK_TOKEN;
  if (typeof expected !== 'string' || expected === '') {
    console.error('kofi: KOFI_WEBHOOK_TOKEN is not set; refusing every delivery');
    return json({ error: 'not_configured' }, 503);
  }

  let fields: Record<string, unknown>;
  try {
    const text = await boundedBody(request);
    if (text === null) return json({ error: 'body_too_large' }, 413);
    const data = new URLSearchParams(text).get('data');
    if (data === null) return json({ error: 'malformed_body' }, 400);
    const parsed = asRecord(JSON.parse(data));
    if (parsed === null) return json({ error: 'malformed_body' }, 400);
    fields = parsed;
  } catch {
    return json({ error: 'malformed_body' }, 400);
  }

  const given = fields.verification_token;
  if (typeof given !== 'string' || !(await sameSecret(given, expected))) {
    return json({ error: 'unauthorized' }, 401);
  }

  const kofiTransactionId = boundedId(fields.kofi_transaction_id);
  const messageId = boundedId(fields.message_id);
  if (kofiTransactionId === null || messageId === null) return json({ error: 'malformed_body' }, 400);

  try {
    const repo = new KofiDonationRepository(env.DB);
    const delivery = classify(fields, kofiTransactionId, messageId);
    const created = await repo.recordIfNew({ ...delivery, receivedAt: Date.now() });

    const row = await repo.byTransaction(kofiTransactionId);
    if (row === null) return json({ error: 'internal' }, 500);

    // The insert is the mutex, so a replay finds the row the first delivery wrote and answers `200`
    // without touching it: the first delivery decided the outcome, whatever the retry's fields say.
    // `outcome` and `created` let a downstream consumer (the n8n workflow that emails the donor) tell
    // a new qualifying donation from a replay or an ignored payment without repeating the rules here.
    return received(row.outcome, created);
  } catch (failure) {
    console.error('kofi: could not process a delivery', failure);
    return json({ error: 'internal' }, 500);
  }
}
