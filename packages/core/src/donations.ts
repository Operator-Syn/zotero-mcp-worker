/**
 * D1 repository for donations (issue #64): the idempotency record for PayPal
 * webhook deliveries, the invoice arithmetic that decides whether a paid event
 * bought a full boost, and the payload builder that creates the invoice naming
 * the tenant (issue #72).
 *
 * Idempotency belongs to the schema, not to a read-then-write in this module:
 * `event_id` is the primary key and `recordIfNew` is one `INSERT ... ON
 * CONFLICT DO NOTHING`, so two deliveries of the same event cannot both see
 * "not present yet". The caller inserts before the side effect and records the
 * outcome after it.
 *
 * The invoice checks are pure and defensive. PayPal fires
 * `INVOICING.INVOICE.PAID` for partial and pending payments too, and the money
 * fields are decimal strings, so neither `status` alone nor `Number(value)` is
 * allowed to decide a grant. `isFullyPaid` requires `status === 'PAID'`, a
 * total, a paid amount, and paid >= total, compared as integers.
 *
 * Every statement is a constant with `?` placeholders and values arrive only
 * through `bind()`. The clock, like everywhere else in this package, is the
 * caller's argument.
 */

export interface DonationEventInput {
  eventType: string;
  /** The tenant the delivery names, or null when it names none this database knows. */
  tenantId: string | null;
  /** PayPal's money string as delivered, or null when the event carries none. */
  amount: string | null;
  /** Epoch milliseconds, supplied by the caller. */
  receivedAt: number;
}

/** What the endpoint did with a first delivery. */
export type DonationOutcome = 'granted' | `refused:${string}` | `ignored:${string}`;

export const DONATION_SQL = {
  insertEvent:
    'INSERT INTO donation_events (event_id, event_type, tenant_id, amount, received_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING',
  recordOutcome: 'UPDATE donation_events SET outcome = ? WHERE event_id = ?',
} as const;

export class DonationRepository {
  constructor(private readonly db: D1Database) {}

  /**
   * Insert the delivery, returning true only when this call created the row.
   * False is a replay: another delivery of the same event already owns it.
   */
  async recordIfNew(eventId: string, event: DonationEventInput): Promise<boolean> {
    const result = await this.db
      .prepare(DONATION_SQL.insertEvent)
      .bind(eventId, event.eventType, event.tenantId, event.amount, event.receivedAt)
      .run();
    return result.meta.changes === 1;
  }

  async outcome(eventId: string, outcome: DonationOutcome): Promise<void> {
    await this.db.prepare(DONATION_SQL.recordOutcome).bind(outcome, eventId).run();
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * A PayPal money value as an integer in millionths. The schema says a decimal
 * string; anything else is absent rather than zero, because "unknown" and
 * "nothing paid" must not grant the same boost.
 */
const MONEY = /^(\d+)(?:\.(\d+))?$/;

function minorUnits(value: unknown): bigint | null {
  if (typeof value !== 'string') return null;
  const match = MONEY.exec(value.trim());
  if (match?.[1] === undefined) return null;
  const fraction = (match[2] ?? '').padEnd(6, '0').slice(0, 6);
  return BigInt(match[1]) * 1_000_000n + BigInt(fraction);
}

function moneyMinor(value: unknown): bigint | null {
  const money = asRecord(value);
  return money === null ? null : minorUnits(money.value);
}

function moneyText(value: unknown): string | null {
  const money = asRecord(value);
  const text = money?.value;
  return typeof text === 'string' && minorUnits(text) !== null ? text : null;
}

/** Format millionths without trailing zeroes, for a summed payment array. */
function formatMinor(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const units = absolute / 1_000_000n;
  const fraction = (absolute % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${units}${fraction === '' ? '' : `.${fraction}`}`;
}

/**
 * The amount paid, in millionths. Invoicing v2 returns `payments` as an object
 * with `paid_amount`; the webhook sample returns it as an array of payments,
 * each with an amount. A missing or unparseable field is null, never zero.
 */
function paidMinor(resource: Record<string, unknown>): bigint | null {
  const payments = resource.payments;
  if (Array.isArray(payments)) {
    let total = 0n;
    for (const payment of payments) {
      const amount = moneyMinor(asRecord(payment)?.amount);
      if (amount === null) return null;
      total += amount;
    }
    return total;
  }
  const paymentsRecord = asRecord(payments);
  return paymentsRecord === null ? null : moneyMinor(paymentsRecord.paid_amount);
}

/** The invoice total, in millionths. `amount` is the summary; the effective total is the fallback. */
function totalMinor(resource: Record<string, unknown>): bigint | null {
  return moneyMinor(resource.amount) ?? moneyMinor(resource.effective_invoice_total);
}

/**
 * The invoice an event carries, unwrapped.
 *
 * PayPal wraps the object in `resource`: an invoicing event delivers
 * `resource: { invoice: { id, status, amount, detail, payments } }`. Reading `status`,
 * `amount` or `detail` off `resource` itself finds none of them, so a real delivery is
 * refused for not being fully paid or for naming no tenant - which is exactly what a
 * measured sandbox delivery did until this was found.
 */
export function invoiceFromEvent(eventResource: unknown): Record<string, unknown> | null {
  const resource = asRecord(eventResource);
  if (resource === null) return null;
  return asRecord(resource.invoice) ?? resource;
}

/**
 * Statuses that mean the money arrived. `PAID` is a payment through PayPal;
 * `MARKED_AS_PAID` is the merchant recording an external payment, which is still
 * payment received. `PARTIALLY_PAID` and `PENDING` are not in this list on purpose.
 */
const SETTLED_STATUSES: readonly string[] = ['PAID', 'MARKED_AS_PAID'];

/** Whether this invoice represents a completed payment, not merely a PAID-labelled partial one. */
export function isFullyPaid(invoiceResource: unknown): boolean {
  const resource = asRecord(invoiceResource);
  if (resource === null || !SETTLED_STATUSES.includes(String(resource.status))) return false;
  const total = totalMinor(resource);
  const paid = paidMinor(resource);
  return total !== null && paid !== null && total >= 0n && paid >= total;
}

/** The donation's amount as PayPal wrote it: what was paid when known, otherwise the invoice total. */
export function invoiceAmount(invoiceResource: unknown): string | null {
  const resource = asRecord(invoiceResource);
  if (resource === null) return null;

  const payments = resource.payments;
  if (Array.isArray(payments)) {
    if (payments.length === 1) {
      const single = moneyText(asRecord(payments[0])?.amount);
      if (single !== null) return single;
    }
    const paid = paidMinor(resource);
    if (paid !== null && paid > 0n) return formatMinor(paid);
  } else {
    const paid = moneyText(asRecord(payments)?.paid_amount);
    if (paid !== null) return paid;
  }

  return moneyText(resource.amount) ?? moneyText(resource.effective_invoice_total);
}

/**
 * The prefix an invoice carries in front of the tenant id.
 *
 * PayPal's v2 invoice has no `custom_id` field: the create call accepts one and silently
 * drops it, so an invoice named only that way arrives with nothing to identify the tenant
 * and the delivery is recorded `ignored:missing_tenant_reference` - money taken, limits unmoved.
 * `detail.reference` is the field that survives, `detail.memo` is the private bookkeeping
 * copy of the same string. The prefix keeps a reference written for another purpose from
 * being read as a tenant.
 */
export const TENANT_REFERENCE_PREFIX = 'eisora-tenant:';

/** The tenant named by the invoice that paid, or null when the invoice names none. */
export function invoiceTenantId(invoiceResource: unknown): string | null {
  const resource = asRecord(invoiceResource);
  if (resource === null) return null;

  const detail = asRecord(resource.detail);
  for (const candidate of [detail?.reference, detail?.memo]) {
    if (typeof candidate !== 'string' || !candidate.startsWith(TENANT_REFERENCE_PREFIX)) continue;
    const id = candidate.slice(TENANT_REFERENCE_PREFIX.length).trim();
    if (id !== '') return id;
  }

  const direct = resource.custom_id;
  if (typeof direct === 'string' && direct !== '') return direct;
  const nested = detail?.custom_id;
  return typeof nested === 'string' && nested !== '' ? nested : null;
}

/**
 * A plain decimal money string with at most two fractional digits. A sign,
 * exponent, thousands separator or surrounding space is not one, so nothing
 * can arrive here that `Number()` would read differently than PayPal does.
 */
const AMOUNT_SHAPE = /^(\d+)(?:\.(\d{1,2}))?$/;

/**
 * The amount, validated and returned unchanged.
 *
 * The value is never converted to a number and never rebuilt: for money, the
 * string PayPal receives has to be the string the operator typed, because a
 * float is a rounding bug in someone's donation. `'0'` and `'0.00'` are refused
 * as non-positive rather than sent as a zero-value invoice.
 */
function donationAmount(amount: unknown): string {
  if (typeof amount !== 'string') {
    throw new RangeError('donation amount must be a string, not a number');
  }
  const match = AMOUNT_SHAPE.exec(amount);
  if (match === null) {
    throw new RangeError(
      `donation amount must be a plain decimal with at most two fractional digits, got ${JSON.stringify(amount)}`,
    );
  }
  const units = (match[1] ?? '').replace(/^0+/, '');
  const cents = (match[2] ?? '').padEnd(2, '0');
  if (units === '' && /^0*$/.test(cents)) {
    throw new RangeError(`donation amount must be positive, got ${JSON.stringify(amount)}`);
  }
  return amount;
}

/**
 * The create payload for one donation invoice.
 *
 * `detail.reference` is the field that survives into the delivery, and
 * `detail.memo` repeats it as the private bookkeeping copy; both carry the
 * tenant through `TENANT_REFERENCE_PREFIX`, never a second literal. Without it
 * the webhook records `ignored:missing_tenant_reference`: money taken and limits
 * unmoved. PayPal assigns the invoice id, so the payload has none.
 */
export function donationInvoice(input: {
  tenantId: string;
  amount: string;
  email: string;
  invoiceNumber: string;
}): Record<string, unknown> {
  const amount = donationAmount(input.amount);
  const reference = `${TENANT_REFERENCE_PREFIX}${input.tenantId}`;
  return {
    detail: {
      reference,
      memo: reference,
      currency_code: 'USD',
      invoice_number: input.invoiceNumber,
      payment_term: { term_type: 'DUE_ON_RECEIPT' },
    },
    items: [
      {
        name: 'Eisora donation',
        quantity: '1',
        unit_amount: { currency_code: 'USD', value: amount },
        unit_of_measure: 'QUANTITY',
      },
    ],
    primary_recipients: [{ billing_info: { email_address: input.email } }],
  };
}
