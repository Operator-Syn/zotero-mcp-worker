/**
 * PayPal donations: `POST /paypal/webhook`, the only unauthenticated route
 * that grants a paid benefit.
 *
 * The route verifies every delivery with PayPal's own postback before it looks
 * at a single field of the event: the signature headers are required, the body
 * is refused above `MAX_EVENT_BYTES` before it is read at all, the raw body is
 * read once and parsed once, and that parsed object is what the
 * `/v1/notifications/verify-webhook-signature` call receives. The token that
 * call spends is the cached one in `paypal.ts`, not a fresh `client_credentials`
 * mint per delivery. Only
 * `verification_status === 'SUCCESS'` continues. Everything after that answers
 * `200`, including ignored events and refusals, because PayPal retries a
 * non-2xx delivery up to 25 times over three days; a `400` is reserved for a
 * delivery that failed verification or is not a webhook event at all.
 *
 * Idempotency is the database's: `recordIfNew` inserts PayPal's event id before
 * the boost is extended, and a replay returns immediately. The invoice's
 * `detail.reference` (and its private twin `detail.memo`) names the tenant as
 * `eisora-tenant:<id>`; `custom_id` is not consulted, and a `PAID` event grants
 * only when the invoice is actually fully paid — PayPal fires `PAID` for
 * partial and pending payments too.
 *
 * A grant is followed by a receipt mail (issue #137), after the audit row, keyed on the event id so a
 * replay sends nothing. It never changes the answer: a failed send is logged by the mailer and the `200`
 * stands.
 */

import {
  type AuditAction,
  AuditRepository,
  DONATION_CURRENCY,
  DonationInvoiceRepository,
  type DonationOutcome,
  DonationRepository,
  effectiveLimits,
  invoiceAmount,
  invoiceFromEvent,
  invoiceIdOf,
  invoiceTenantId,
  isFullyPaid,
  TenantsRepository,
} from '@zmcp/core';
import { isMailAddress, sendMail } from './mail';
import { letterInstant } from './notice-mail';
import { accessToken, forgetAccessToken } from './paypal';

const PAYPAL_PAID = 'INVOICING.INVOICE.PAID';
const PAYPAL_REFUNDED = 'INVOICING.INVOICE.REFUNDED';

const SIGNATURE_HEADERS = [
  'paypal-transmission-id',
  'paypal-transmission-time',
  'paypal-transmission-sig',
  'paypal-cert-url',
  'paypal-auth-algo',
] as const;

interface SignatureHeaders {
  transmissionId: string;
  transmissionTime: string;
  transmissionSig: string;
  certUrl: string;
  authAlgo: string;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function signatureHeaders(request: Request): SignatureHeaders | null {
  const values = SIGNATURE_HEADERS.map((name) => request.headers.get(name));
  if (values.some((value) => value === null || value === '')) return null;
  const [transmissionId, transmissionTime, transmissionSig, certUrl, authAlgo] = values as [
    string,
    string,
    string,
    string,
    string,
  ];
  return { transmissionId, transmissionTime, transmissionSig, certUrl, authAlgo };
}

async function verifyPaypalEvent(
  env: Env,
  headers: SignatureHeaders,
  event: Record<string, unknown>,
): Promise<boolean> {
  const base = env.PAYPAL_API_BASE.replace(/\/+$/, '');
  // One mint, shared with every other PayPal caller: the token is cached in
  // `paypal.ts` for its lifetime, so a delivery that arrives while it is live
  // costs one subrequest instead of two.
  const token = await accessToken(env);
  const response = await fetch(`${base}/v1/notifications/verify-webhook-signature`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      auth_algo: headers.authAlgo,
      cert_url: headers.certUrl,
      transmission_id: headers.transmissionId,
      transmission_sig: headers.transmissionSig,
      transmission_time: headers.transmissionTime,
      webhook_id: env.PAYPAL_WEBHOOK_ID,
      webhook_event: event,
    }),
  });
  if (response.status === 401) {
    // The token died before the lifetime PayPal declared it with. Drop it, so
    // the next delivery mints rather than serving the corpse for the margin.
    forgetAccessToken(env);
    return false;
  }
  if (!response.ok) return false;
  const body = asRecord(await response.json());
  return body?.verification_status === 'SUCCESS';
}

async function recordOutcome(repo: DonationRepository, eventId: string, outcome: DonationOutcome): Promise<void> {
  try {
    await repo.outcome(eventId, outcome);
  } catch (failure) {
    console.error(`donations: could not record outcome ${outcome} for ${eventId}`, failure);
  }
}

/**
 * Record the tenant-level action. The boost is already extended, so a failed
 * audit write is logged and the `200` stands; failing the response would not
 * undo the grant and would invite a retry that grants nothing.
 */
async function auditDonation(
  env: Env,
  tenantId: string,
  action: Extract<AuditAction, 'donation_received' | 'donation_refunded'>,
  eventId: string,
  amount: string | null,
  at: number,
): Promise<void> {
  try {
    await new AuditRepository(env.DB).record({
      tenantId,
      actorKind: 'system',
      actorId: null,
      action,
      field: 'donation',
      eventId,
      amount,
      at,
    });
  } catch (failure) {
    console.error(`audit: could not record ${action}`, failure);
  }
}

/**
 * The refund delivery's write: the audit row, and with it the invoice's move from `paid` to
 * `reversed`, in one batch so the record and the row cannot disagree. The boost is untouched: a
 * reversal shortens nothing. The move matches only a `paid` row, so a refund for an unpaid, unknown
 * or already reversed invoice changes no invoice. As with every audit write here, a failure is logged
 * and the `200` stands: the event is already recorded, so a retry would only be skipped as a replay.
 */
async function reverseInvoice(
  env: Env,
  tenantId: string,
  resource: Record<string, unknown> | null,
  eventId: string,
  amount: string | null,
  at: number,
): Promise<void> {
  try {
    const audit = new AuditRepository(env.DB).recordStatement({
      tenantId,
      actorKind: 'system',
      actorId: null,
      action: 'donation_refunded',
      field: 'donation',
      eventId,
      amount,
      at,
    });
    const invoiceId = resource === null ? null : invoiceIdOf(resource);
    await env.DB.batch(
      invoiceId === null ? [audit] : [new DonationInvoiceRepository(env.DB).markReversedStatement(invoiceId), audit],
    );
  } catch (failure) {
    console.error('donations: could not record the reversal', failure);
  }
}

/** The key one donation event's receipt is claimed under in `email_log`: a replay is a duplicate with no fetch. */
export function receiptMailKey(eventId: string): string {
  return `receipt:${eventId}`;
}

/**
 * Mail the donor a receipt for a grant that has just been made. Called after the boost is granted and the
 * audit row is written, and it never throws: the grant stands whatever happens here, and a mail that could
 * not be sent must not turn a delivery PayPal would then retry into a failure.
 *
 * Every value comes from the verified event's invoice (`invoiceId`, `amount`), the stored invoice row
 * (`currency`) and the tenant row read after the grant (`boostUntil`); none comes from the request body.
 * The limits come from `effectiveLimits` at the delivery's own instant, so the figures printed are the ones
 * the gate will enforce. An address-less account, a missing invoice id or amount, or a boost that is not
 * live sends nothing and logs nothing: there is nothing true to say.
 */
async function mailReceipt(
  env: Env,
  tenantId: string,
  resource: Record<string, unknown>,
  eventId: string,
  receivedAt: number,
): Promise<void> {
  try {
    const invoiceId = invoiceIdOf(resource);
    const amount = invoiceAmount(resource);
    if (invoiceId === null || amount === null) return;

    const now = new Date(receivedAt);
    const boostUntil = (await new TenantsRepository(env.DB).getTenant(tenantId))?.boostUntil ?? null;
    if (boostUntil === null || !(now.getTime() < boostUntil)) return;
    const limits = effectiveLimits(boostUntil, now);

    const account = await env.DB.prepare(
      'SELECT a.email AS email FROM accounts a JOIN tenants t ON t.account_id = a.id WHERE t.id = ?1',
    )
      .bind(tenantId)
      .first<{ email: string | null }>();
    const to = account?.email;
    if (typeof to !== 'string' || !isMailAddress(to)) return;

    // The invoice this service sent names its own currency; a delivery for one it never sent falls back
    // to the one currency `isFullyPaid` already required of every grant.
    const stored = await new DonationInvoiceRepository(env.DB).byInvoiceId(invoiceId, tenantId);
    const currency = stored?.currency ?? DONATION_CURRENCY;

    await sendMail(env.DB, env, {
      tenantId,
      to,
      template: 'receipt',
      vars: {
        amount,
        currency,
        invoiceId,
        endsOn: letterInstant(new Date(boostUntil).toISOString()),
        dailyCap: limits.dailyCap,
        rateBurst: limits.rateBurst,
        rateRefillPerSecond: limits.rateRefillPerSecond,
      },
      idempotencyKey: receiptMailKey(eventId),
    });
  } catch (failure) {
    console.error('donations: could not send the receipt, the grant stands', failure);
  }
}

/**
 * Cap on one delivery's body: 64 KiB.
 *
 * A measured `INVOICING.INVOICE.*` event is a few kilobytes, so this is
 * headroom rather than a limit a real delivery meets. It exists because the
 * route is unauthenticated until the signature check: without it, a caller who
 * holds no credential can make the isolate buffer and parse a body up to the
 * platform's own request cap, on memory and CPU this Worker pays for.
 */
export const MAX_EVENT_BYTES = 64 * 1024;

/**
 * The delivery's body, refused once it passes the cap instead of being
 * buffered whole, or `null` when it must be refused.
 *
 * `Content-Length` is read first because it costs nothing, but it is the
 * sender's word: the reader below counts the bytes it actually receives, so a
 * missing or understated header cannot stream past the cap.
 */
async function boundedBody(request: Request): Promise<Uint8Array | null> {
  const declaredHeader = request.headers.get('content-length');
  const declared = declaredHeader === null ? null : Number(declaredHeader);
  if (declared !== null && Number.isFinite(declared) && declared > MAX_EVENT_BYTES) {
    // Do not await the cancel: its rejection (a stream that cannot be drained)
    // must not replace the refusal we are about to report.
    request.body?.cancel().catch(() => {});
    return null;
  }

  const body = request.body;
  if (body === null) return new Uint8Array();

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
  return bytes;
}

export async function handleDonationWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { Allow: 'POST', 'Content-Type': 'application/json' },
    });
  }

  const headers = signatureHeaders(request);
  if (headers === null) return json({ error: 'missing_signature' }, 400);

  let event: Record<string, unknown>;
  try {
    // Bounded, not `request.text()`: the cap is what keeps an unauthenticated
    // caller from choosing how much this isolate buffers and parses.
    const bytes = await boundedBody(request);
    if (bytes === null) return json({ error: 'body_too_large' }, 400);
    const parsed = asRecord(JSON.parse(new TextDecoder().decode(bytes)));
    if (parsed === null) return json({ error: 'malformed_event' }, 400);
    event = parsed;
  } catch {
    return json({ error: 'malformed_event' }, 400);
  }

  try {
    if (!(await verifyPaypalEvent(env, headers, event))) return json({ error: 'unverified' }, 400);
  } catch (failure) {
    console.error('donations: could not verify a PayPal delivery', failure);
    return json({ error: 'unverified' }, 400);
  }

  const eventId = event.id;
  const eventType = event.event_type;
  if (typeof eventId !== 'string' || eventId === '' || typeof eventType !== 'string') {
    return json({ error: 'malformed_event' }, 400);
  }

  // `resource` wraps the object: an invoice event delivers `{ invoice: {...} }`.
  const resource = invoiceFromEvent(event.resource);
  const namedTenant = resource === null ? null : invoiceTenantId(resource);
  const tenant = namedTenant === null ? null : await new TenantsRepository(env.DB).getTenant(namedTenant);
  const amount = resource === null ? null : invoiceAmount(resource);
  const receivedAt = Date.now();

  const donations = new DonationRepository(env.DB);
  const first = await donations.recordIfNew(eventId, {
    eventType,
    tenantId: tenant?.id ?? null,
    amount,
    receivedAt,
  });
  if (!first) return json({ received: true });

  if (eventType === PAYPAL_PAID) {
    if (namedTenant === null) {
      await recordOutcome(donations, eventId, 'ignored:missing_tenant_reference');
    } else if (tenant === null) {
      await recordOutcome(donations, eventId, 'refused:unknown_tenant');
    } else if (resource === null || !isFullyPaid(resource)) {
      await recordOutcome(donations, eventId, 'refused:not_fully_paid');
    } else {
      // One batch, so the grant and the invoice's state cannot disagree. A delivery that
      // names no invoice id (or one this service never sent) still grants: the UPDATE
      // just matches nothing.
      const grant = new TenantsRepository(env.DB).boostStatement(tenant.id, new Date(receivedAt));
      const invoiceId = invoiceIdOf(resource);
      await env.DB.batch(
        invoiceId === null
          ? [grant]
          : [grant, new DonationInvoiceRepository(env.DB).markPaidStatement(invoiceId, receivedAt)],
      );
      await auditDonation(env, tenant.id, 'donation_received', eventId, amount, receivedAt);
      await recordOutcome(donations, eventId, 'granted');
      await mailReceipt(env, tenant.id, resource, eventId, receivedAt);
    }
    return json({ received: true });
  }

  if (eventType === PAYPAL_REFUNDED) {
    if (tenant === null) {
      await recordOutcome(donations, eventId, 'ignored:unknown_tenant');
    } else {
      await reverseInvoice(env, tenant.id, resource, eventId, amount, receivedAt);
      await recordOutcome(donations, eventId, 'ignored:refund');
    }
    return json({ received: true });
  }

  await recordOutcome(donations, eventId, 'ignored:unsupported_event');
  return json({ received: true });
}
