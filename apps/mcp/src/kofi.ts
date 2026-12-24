/**
 * Ko-fi donations: `POST /kofi/webhook`, which mints a redeem code for a donor who paid on Ko-fi and mails
 * it to them (issue #278). `docs/16-kofi.md` owns the reasoning.
 *
 * Ko-fi posts `application/x-www-form-urlencoded` with ONE field, `data`, a JSON string. It signs nothing:
 * `verification_token` inside that JSON is a static shared secret, compared here in constant time against
 * `KOFI_WEBHOOK_TOKEN`. The route is server-to-server, so it sits outside the bearer, tenancy and Origin
 * branches, and it touches neither PayPal nor Zotero nor a tenant: a Ko-fi payment names no account, and
 * the code it mints is bound to one only when the donor spends it signed in (#154).
 *
 * Ko-fi retries until it is answered `200`, with the same `kofi_transaction_id`, and the table is the
 * mutex: `recordIfNew` decides which delivery owns a payment. Everything that is final answers `200`; the
 * two answers that ask Ko-fi to come back are a mail that did not go and a database that failed (`500`).
 * A refusal that must not be retried is `4xx`: a body that is not Ko-fi's, a wrong token.
 *
 * The plaintext code exists only between `generateDonationCode` and the template render. It is never
 * stored, logged or answered.
 */

import {
  DONATION_CURRENCY,
  DonationCodeRepository,
  donationAmountAccepted,
  generateDonationCode,
  KofiDonationRepository,
  type KofiDonationRow,
  type KofiOutcome,
  kofiOutcomeRetryable,
} from '@zmcp/core';
import { MAX_EVENT_BYTES } from './donations';
import { isMailAddress, type MailResult, sendMail } from './mail';

export const KOFI_WEBHOOK_ROUTE = '/kofi/webhook';

/**
 * The `email_log` scope a Ko-fi donor's mail is partitioned under. `email_log.tenant_id` is `TEXT NOT NULL`
 * with no foreign key and `sendMail` refuses an empty one, and a Ko-fi donor has no tenant, so the log
 * names the rail instead. The recipient is read from the `kofi_donations` row, never from a request.
 */
export const KOFI_LOG_SCOPE = 'kofi';

/** The longest transaction or message id accepted: Ko-fi's are UUIDs, so this is headroom, not a limit it meets. */
const MAX_ID_LENGTH = 100;
const MAX_NAME_LENGTH = 100;

/**
 * The `email_log` key of one send. An `email_log` claim stays spent after a failed send, so the key is per
 * attempt: the first is `donation-code:<id>`, the nth (n >= 2) is `donation-code:<id>:<n>`.
 */
export function donationCodeMailKey(kofiTransactionId: string, attempt: number): string {
  return attempt <= 1 ? `donation-code:${kofiTransactionId}` : `donation-code:${kofiTransactionId}:${attempt}`;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function received(): Response {
  return json({ received: true });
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
 * ask: is it a donation, in the one currency, for an amount a donation may be, and is there anywhere to
 * send the code. Personal data is kept only for a payment that gets that far: an ignored payment keeps no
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

/**
 * Mint one code for a payment this delivery owns, mail it, and settle the row. Returns the response.
 *
 * `beginAttempt` runs first and its number names the mail's key. A failure of the mint or the counter
 * throws to the caller (`500`, Ko-fi retries); a failed mail settles `mail_failed` and answers `500` for
 * the same reason. The recipient, amount and currency are the row's, read after the insert, so a retry
 * sends to what the first delivery stored and never to what a later request says.
 */
async function mintAndMail(env: Env, repo: KofiDonationRepository, row: KofiDonationRow): Promise<Response> {
  const amount = donationAmountAccepted(row.amount);
  if (amount === null || row.currency !== DONATION_CURRENCY || !isMailAddress(row.email)) {
    // The row was written by this route only for a payment that passed all three, so this is a damaged row.
    console.error(`kofi: ${row.kofiTransactionId} is retryable but is not a mailable donation`);
    return json({ error: 'unprocessable' }, 500);
  }

  const attempt = await repo.beginAttempt(row.kofiTransactionId);
  if (attempt === null) return received();

  // A fresh code every attempt: a code whose mail failed is an inert row nobody holds, and a mail that
  // timed out after delivering leaves two live codes with one held, bounded by this donation's value.
  const { code, hash } = await generateDonationCode();
  await new DonationCodeRepository(env.DB).issue(hash, amount, Date.now());

  const result: MailResult = await sendMail(env.DB, env, {
    tenantId: KOFI_LOG_SCOPE,
    to: row.email,
    template: 'donation-code',
    vars: { code, amount, currency: row.currency },
    idempotencyKey: donationCodeMailKey(row.kofiTransactionId, attempt),
  });

  if (result.status !== 'sent') {
    await repo.settle(row.kofiTransactionId, 'mail_failed');
    return json({ error: 'mail_failed' }, 500);
  }
  try {
    await repo.settle(row.kofiTransactionId, 'code_sent');
  } catch (failure) {
    // The code is in the donor's hands; answering non-200 would only mint and mail a second one.
    console.error(`kofi: could not record code_sent for ${row.kofiTransactionId}`, failure);
  }
  return received();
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
    await repo.recordIfNew({ ...delivery, receivedAt: Date.now() });

    const row = await repo.byTransaction(kofiTransactionId);
    if (row === null) return json({ error: 'internal' }, 500);

    // The insert is the mutex, so it is the row, not who inserted it, that says what is left to do: a payment
    // that is final (mailed, ignored, no address) is answered `200`, and one that is `pending` or
    // `mail_failed` is this delivery's to mint for, whether it just created the row or an earlier
    // delivery's attempt died or failed.
    if (!kofiOutcomeRetryable(row.outcome)) return received();
    return await mintAndMail(env, repo, row);
  } catch (failure) {
    console.error('kofi: could not process a delivery', failure);
    return json({ error: 'internal' }, 500);
  }
}
