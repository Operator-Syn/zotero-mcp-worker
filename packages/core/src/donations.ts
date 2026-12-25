/**
 * D1 repository for donations (issue #64): the idempotency record for PayPal
 * webhook deliveries, the invoice arithmetic that decides whether a paid event
 * bought a full boost, and the payload builder that creates the invoice naming
 * the tenant (issue #72).
 *
 * The invoices this service itself sent are recorded in `donation_invoices`, each
 * under the idempotency key of the intent that made it, so a double-click or a retry
 * of one intent reads that invoice back instead of mailing a second one (#165).
 * That table is written only after PayPal confirms the send; the webhook does
 * not touch it, and the grant still comes only from the webhook.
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
 * positive total, a paid amount that covers it, and both of them denominated in
 * the currency this service charges in, compared as integers: a zero-total
 * invoice and a payment in another currency are not donations (#210).
 *
 * Every statement is a constant with `?` placeholders and values arrive only
 * through `bind()`. The clock, like everywhere else in this package, is the
 * caller's argument.
 */

import { BOOST_DURATION_DAYS } from './tenants';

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

/**
 * How long a claimed event may stay without an outcome before a replay may take it over (#385). A delivery
 * that is still running holds its claim for this long; one whose Worker died after the claim is re-driven
 * by PayPal's next retry once the lease has lapsed.
 */
export const DONATION_EVENT_LEASE_MS = 60_000;

/** The outcome that records PayPal reversing an invoice this service had not yet seen paid (#383). */
export function refundBeforePaidOutcome(invoiceId: string): DonationOutcome {
  return `ignored:refund_before_paid:${invoiceId}`;
}

const BOOST_DURATION_MS = BOOST_DURATION_DAYS * 24 * 60 * 60 * 1000;

export const DONATION_SQL = {
  /**
   * Claim an event: `?1`..`?5` as `insertEvent`, `?6` the instant before which an outcome-less claim counts
   * as abandoned. A new id inserts; an existing row is taken over only while it has no outcome and its claim
   * is older than the lease, so a finished or in-flight delivery changes nothing (`changes() = 0`).
   */
  claimEvent: `INSERT INTO donation_events (event_id, event_type, tenant_id, amount, received_at) VALUES (?1, ?2, ?3, ?4, ?5)
    ON CONFLICT (event_id) DO UPDATE SET received_at = excluded.received_at
    WHERE donation_events.outcome IS NULL AND donation_events.received_at <= ?6`,
  /** The three statements below read `changes()` of the statement just before them in one `db.batch`. */
  markPaidIfPrevious:
    "UPDATE donation_invoices SET status = 'paid', paid_at = ?1 WHERE invoice_id = ?2 AND status = 'pending' AND changes() = 1 AND NOT EXISTS (SELECT 1 FROM donation_events e WHERE e.tenant_id = donation_invoices.tenant_id AND e.outcome = 'ignored:refund_before_paid:' || donation_invoices.invoice_id)",
  /**
   * Record the refund-before-paid fact (`?1` the outcome, `?2` the refund's event, `?3` the invoice, `?4` the
   * tenant) only while the invoice is still pending. It rides in the refund's own batch beside the
   * `paid -> reversed` move, and `markPaidIfPrevious` refuses once it exists, so a PAID racing the refund
   * cannot grant whichever of the two batches commits first (#383).
   */
  recordReversalIfPending:
    "UPDATE donation_events SET outcome = ?1 WHERE event_id = ?2 AND EXISTS (SELECT 1 FROM donation_invoices WHERE invoice_id = ?3 AND tenant_id = ?4 AND status = 'pending')",
  /** Same arithmetic as the tenants module's boost statement; a test pins the two together. */
  boostIfPrevious:
    'UPDATE tenants SET boost_until = MAX(COALESCE(boost_until, ?2), ?2) + ?3 WHERE id = ?1 AND changes() = 1',
  grantedIfPrevious: "UPDATE donation_events SET outcome = 'granted' WHERE event_id = ?1 AND changes() = 1",
  reversalRecorded: 'SELECT 1 AS found FROM donation_events WHERE tenant_id = ?1 AND outcome = ?2 LIMIT 1',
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

  /**
   * Claim an event for processing: true when this call inserted the row or took over a claim whose
   * Worker died before writing an outcome (older than `DONATION_EVENT_LEASE_MS`). False is a replay of a
   * finished or still-running delivery.
   */
  async claim(eventId: string, event: DonationEventInput): Promise<boolean> {
    const result = await this.db
      .prepare(DONATION_SQL.claimEvent)
      .bind(
        eventId,
        event.eventType,
        event.tenantId,
        event.amount,
        event.receivedAt,
        event.receivedAt - DONATION_EVENT_LEASE_MS,
      )
      .run();
    return (result.meta.changes ?? 0) === 1;
  }

  /**
   * Claim, grant and mark in one `db.batch` (#384, #385): the claim, the pending-to-paid move of
   * `invoiceId` (null when the grant is not tied to a pending invoice), the boost and the `granted` outcome
   * each run only if the statement before it changed a row, so a replay, a second paid event for the same
   * invoice or a crash cannot leave a grant without its record or a record without its grant.
   */
  async claimAndGrant(
    eventId: string,
    event: DonationEventInput & { tenantId: string },
    invoiceId: string | null,
  ): Promise<{ claimed: boolean; granted: boolean }> {
    const statements = [
      this.db
        .prepare(DONATION_SQL.claimEvent)
        .bind(
          eventId,
          event.eventType,
          event.tenantId,
          event.amount,
          event.receivedAt,
          event.receivedAt - DONATION_EVENT_LEASE_MS,
        ),
    ];
    if (invoiceId !== null) {
      statements.push(this.db.prepare(DONATION_SQL.markPaidIfPrevious).bind(event.receivedAt, invoiceId));
    }
    statements.push(
      this.db.prepare(DONATION_SQL.boostIfPrevious).bind(event.tenantId, event.receivedAt, BOOST_DURATION_MS),
    );
    statements.push(this.db.prepare(DONATION_SQL.grantedIfPrevious).bind(eventId));
    const results = await this.db.batch(statements);
    const grant = results[statements.length - 2];
    return { claimed: (results[0]?.meta.changes ?? 0) === 1, granted: (grant?.meta.changes ?? 0) === 1 };
  }

  /** True when a refund delivery already recorded the reversal of `invoiceId` for this tenant (#383). */
  async reversalRecorded(tenantId: string, invoiceId: string): Promise<boolean> {
    const row = await this.db
      .prepare(DONATION_SQL.reversalRecorded)
      .bind(tenantId, refundBeforePaidOutcome(invoiceId))
      .first<{ found: number }>();
    return row !== null;
  }

  /** The statement that stores the refund-before-paid fact on the refund's event, unrun, for its batch (#383). */
  reversalFactStatement(eventId: string, tenantId: string, invoiceId: string): D1PreparedStatement {
    return this.db
      .prepare(DONATION_SQL.recordReversalIfPending)
      .bind(refundBeforePaidOutcome(invoiceId), eventId, invoiceId, tenantId);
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

/** The currency a money object names, or null when it names none. */
function moneyCurrency(value: unknown): string | null {
  const money = asRecord(value);
  const code = money?.currency_code;
  return typeof code === 'string' ? code : null;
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

/**
 * The invoice total, in millionths, and the currency it is written in. `amount` is the summary; the
 * effective total is the fallback.
 */
function totalMinor(resource: Record<string, unknown>): { minor: bigint; currency: string | null } | null {
  for (const field of ['amount', 'effective_invoice_total']) {
    const money = asRecord(resource[field]);
    if (money === null) continue;
    const minor = minorUnits(money.value);
    if (minor !== null) return { minor, currency: moneyCurrency(money) };
  }
  return null;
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

/**
 * Whether every amount that was paid is denominated in `currency`.
 *
 * `minorUnits` reads only `.value`, so without this a paid invoice in another currency satisfies
 * `paid >= total` as a pair of integers and buys a boost this service never charged for (#210). A
 * payment that names no currency is unknown rather than this one, the same rule that keeps an absent
 * amount from reading as zero.
 */
function paidInCurrency(resource: Record<string, unknown>, currency: string): boolean {
  const payments = resource.payments;
  if (Array.isArray(payments)) {
    return payments.every((payment) => moneyCurrency(asRecord(payment)?.amount) === currency);
  }
  return moneyCurrency(asRecord(payments)?.paid_amount) === currency;
}

/**
 * Whether this invoice represents a completed payment, not merely a PAID-labelled partial one.
 *
 * `currency` is the code this service charges in. It is an argument with the module's own constant as
 * its default, so the caller states the rail it is granting for without every call site having to (#210).
 */
export function isFullyPaid(invoiceResource: unknown, currency: string = DONATION_CURRENCY): boolean {
  const resource = asRecord(invoiceResource);
  if (resource === null || !SETTLED_STATUSES.includes(String(resource.status))) return false;
  const total = totalMinor(resource);
  const paid = paidMinor(resource);
  if (total === null || paid === null) return false;
  // A zero total is not a payment: PAID with no money moved would otherwise grant a boost (#210).
  if (total.minor <= 0n || paid < total.minor) return false;
  return total.currency === currency && paidInCurrency(resource, currency);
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

/** PayPal's id for the invoice an event carries, or null when it names none. */
export function invoiceIdOf(invoiceResource: unknown): string | null {
  const id = asRecord(invoiceResource)?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/**
 * The tenant named by the invoice that paid, or null when the invoice names none.
 *
 * Only the prefixed `detail.reference` and `detail.memo` can name a tenant (#208). `custom_id` is not
 * evidence: this service never writes it, so a value there was written outside the Worker, and reading
 * it as a tenant let any invoice naming a real tenant id buy that tenant a boost with nothing showing
 * it was a donation. A delivery that names nothing here is recorded `ignored:missing_tenant_reference`.
 */
export function invoiceTenantId(invoiceResource: unknown): string | null {
  const resource = asRecord(invoiceResource);
  if (resource === null) return null;

  const detail = asRecord(resource.detail);
  for (const candidate of [detail?.reference, detail?.memo]) {
    if (typeof candidate !== 'string' || !candidate.startsWith(TENANT_REFERENCE_PREFIX)) continue;
    const id = candidate.slice(TENANT_REFERENCE_PREFIX.length).trim();
    if (id !== '') return id;
  }

  return null;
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
  /**
   * When the checkout link stops being offered, epoch milliseconds. Given, the invoice carries the same
   * deadline to PayPal as a due date (UTC, a date and not an instant: that is all `payment_term` takes), so
   * a payer opening the email after it lapsed is told so. Omitted, the invoice is due on receipt.
   */
  expiresAt?: number;
}): Record<string, unknown> {
  const amount = donationAmount(input.amount);
  const reference = `${TENANT_REFERENCE_PREFIX}${input.tenantId}`;
  return {
    detail: {
      reference,
      memo: reference,
      currency_code: DONATION_CURRENCY,
      invoice_number: input.invoiceNumber,
      payment_term:
        input.expiresAt === undefined
          ? { term_type: 'DUE_ON_RECEIPT' }
          : { term_type: 'DUE_ON_DATE_SPECIFIED', due_date: new Date(input.expiresAt).toISOString().slice(0, 10) },
    },
    items: [
      {
        name: 'Eisora donation',
        quantity: '1',
        unit_amount: { currency_code: DONATION_CURRENCY, value: amount },
        unit_of_measure: 'QUANTITY',
      },
    ],
    primary_recipients: [{ billing_info: { email_address: input.email } }],
  };
}

/**
 * What a signed-in donation may ask for, in whole cents. A person donating from
 * the dashboard is choosing from this range, and the route refuses anything
 * outside it before PayPal sees an invoice.
 *
 * The floor is low on purpose (owner, 2026-12-21): a donation is a thank-you,
 * not a price, and the benefit is the same whatever is given. It costs the
 * donor real money at the bottom of the range -- PayPal's fixed fee takes
 * roughly 40% of $1.25 -- which is the donor's to decide, not a reason to set a
 * higher floor.
 */
export const DONATION_MIN_AMOUNT = '1.25';
/**
 * Ko-fi's own floor: its page allows a $1.00 gift, so the Ko-fi webhook accepts an
 * amount from `KOFI_DONATION_MIN_AMOUNT` up to the shared `DONATION_MAX_AMOUNT`,
 * while PayPal's route and operator code minting keep `DONATION_MIN_AMOUNT`.
 */
export const KOFI_DONATION_MIN_AMOUNT = '1.00';
export const DONATION_MAX_AMOUNT = '500.00';

/**
 * The shape of an idempotency key: the 36-character lowercase form `crypto.randomUUID()` emits. The
 * client mints one per press and resends it on a retry; the server only checks that it is that shape,
 * because a key is a name for an intent and anything else is not one.
 */
const IDEMPOTENCY_KEY_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The key when it is one, or null. Null rather than an exception: the caller answers HTTP. */
export function donationIdempotencyKeyAccepted(key: unknown): string | null {
  return typeof key === 'string' && IDEMPOTENCY_KEY_SHAPE.test(key) ? key : null;
}

/**
 * How long an unpaid invoice lives before the sweep cancels it (#182). An invoice here is a checkout
 * link, not a bill: the person who asked to donate is in the browser, and the email PayPal sends is a
 * courtesy copy of the same link. Twenty-four hours honours a same-day intent and that email, and is
 * short enough that an abandoned attempt does not read "waiting" for ever. It is the one number: the row's
 * `expires_at`, the sweep and PayPal's due date all come from it.
 */
export const DONATION_INVOICE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The amount a donation may use, or null when it is not one.
 *
 * The invoice's own rule first (a plain decimal, at most two fractional digits,
 * positive), then the floor and ceiling of `minimum` (default
 * `DONATION_MIN_AMOUNT`) and `DONATION_MAX_AMOUNT`, compared in millionths so
 * `'1.24'` is under the default floor for the reason arithmetic gives, not
 * because a float rounded. A rail with its own floor passes it, e.g.
 * `KOFI_DONATION_MIN_AMOUNT` for the Ko-fi webhook; the ceiling is shared. Null
 * rather than an exception: the caller answers HTTP, and the refusal shape is
 * its own.
 */
export function donationAmountAccepted(amount: unknown, minimum: string = DONATION_MIN_AMOUNT): string | null {
  if (typeof amount !== 'string' || AMOUNT_SHAPE.exec(amount) === null) return null;
  const minor = moneyMinor({ value: amount });
  const floor = moneyMinor({ value: minimum });
  const ceiling = moneyMinor({ value: DONATION_MAX_AMOUNT });
  if (minor === null || floor === null || ceiling === null) return null;
  return minor >= floor && minor <= ceiling ? amount : null;
}

/**
 * The currency every donation is charged in today, and the one the invoice payload, the stored row and
 * the statement all name. It is the only place the code is typed: a second rail adds its own constant
 * and stores its own code, never a figure converted back to this one (#161).
 */
export const DONATION_CURRENCY = 'USD';

export const DONATION_INVOICE_SQL = {
  insert:
    'INSERT INTO donation_invoices (invoice_id, tenant_id, amount, currency, created_at, expires_at, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
  /**
   * The row for one intent, in any status: `?1` the tenant, `?2` the idempotency key. The pair is unique
   * (the partial index `donation_invoices_tenant_intent`), so there is at most one. The status is not a
   * filter: a paid, reversed or cancelled intent is still that intent, and the caller answers by it.
   * Neither is the expiry: `expires_at` comes back with the row so the caller can tell a live invoice
   * from one that lapsed before the sweep closed it (#243), which is a decision this statement cannot make.
   */
  forIntent: `SELECT invoice_id, amount, status, created_at, expires_at FROM donation_invoices
     WHERE tenant_id = ?1 AND idempotency_key = ?2`,
  /**
   * One invoice by PayPal's id, for one tenant: `?1` the invoice, `?2` the tenant. The tenant is part of
   * the match, so an id that belongs to another tenant (or that this service never sent) reads as no row
   * and never as someone else's amount. The status is not a filter: the caller answers by it.
   */
  byInvoiceId: `SELECT invoice_id, amount, currency, status, paid_at FROM donation_invoices
     WHERE invoice_id = ?1 AND tenant_id = ?2`,
  /** Pending invoices whose expiry is at or before `?1`, oldest first, at most `?2`. */
  expired: `SELECT invoice_id FROM donation_invoices
     WHERE status = 'pending' AND expires_at <= ?1
     ORDER BY expires_at ASC, invoice_id ASC LIMIT ?2`,
  /** `?1` the invoice, `?2` now. Moves a still-pending, already-expired row to `cancelled`, and nothing else. */
  markCancelled:
    "UPDATE donation_invoices SET status = 'cancelled' WHERE invoice_id = ? AND status = 'pending' AND expires_at <= ?",
  /** `?1` the instant it cleared, `?2` the invoice. Moves a `pending` row at most once, status and `paid_at` together. */
  markPaid: "UPDATE donation_invoices SET status = 'paid', paid_at = ? WHERE invoice_id = ? AND status = 'pending'",
  /** `?1` the invoice. Only a row already `paid` moves, so a reversal never applies to an unpaid invoice. */
  markReversed: "UPDATE donation_invoices SET status = 'reversed' WHERE invoice_id = ? AND status = 'paid'",
} as const;

export interface DonationInvoiceInput {
  invoiceId: string;
  tenantId: string;
  /** The decimal string PayPal was given, unchanged. */
  amount: string;
  /** Epoch milliseconds, provided by the caller. */
  createdAt: number;
  /** The intent this invoice answers (#165), or absent for a row written without one. */
  idempotencyKey?: string;
}

/** One invoice as stored, read back by PayPal's id: what the webhook's receipt names. */
export interface DonationInvoiceById {
  invoiceId: string;
  amount: string;
  currency: string;
  status: string;
  paidAt: number | null;
}

/** The row an intent resolves to, in whatever status it is in: what the route answers a retry from. */
export interface DonationIntentRow {
  invoiceId: string;
  amount: string;
  status: string;
  createdAt: number;
  /**
   * When a `pending` row stops being payable, or null for a row that never waited on a payer. Read and
   * returned rather than filtered on, because a lapsed invoice still has to be answered — as `cancelled` —
   * and a lookup that dropped it left the route handing back a payer URL that takes no money (#243).
   */
  expiresAt: number | null;
}

/**
 * The invoices this service sent, keyed by PayPal's id.
 *
 * `record` is called once, after the send is confirmed, and a duplicate id is a
 * conflict rather than a second row. `forIntent` is the lookup by idempotency key, in any status (#165). `markPaid` is the one transition in: the paid
 * delivery moves `pending` to `paid` with its `paid_at`, so `pending` means unpaid and a paid
 * invoice is never offered back (#164). `markReversed` is the one move out of `paid`, and only the
 * refund delivery makes it (#166).
 */
export class DonationInvoiceRepository {
  constructor(private readonly db: D1Database) {}

  async record(invoice: DonationInvoiceInput): Promise<void> {
    await this.db
      .prepare(DONATION_INVOICE_SQL.insert)
      .bind(
        invoice.invoiceId,
        invoice.tenantId,
        invoice.amount,
        DONATION_CURRENCY,
        invoice.createdAt,
        invoice.createdAt + DONATION_INVOICE_TTL_MS,
        invoice.idempotencyKey ?? null,
      )
      .run();
  }

  /**
   * The statement that marks an invoice paid, unrun, so the caller can put it in the
   * same `db.batch` as the grant. It matches only a row still `pending`: a replay, an
   * unknown id or a `cancelled` invoice changes nothing. `paidAt` is the caller's clock (epoch
   * milliseconds), written with the status in the one statement so a paid row always has its instant.
   */
  markPaidStatement(invoiceId: string, paidAt: number): D1PreparedStatement {
    return this.db.prepare(DONATION_INVOICE_SQL.markPaid).bind(paidAt, invoiceId);
  }

  /** Mark one invoice paid. True when a pending row moved, false when there was nothing to move. */
  async markPaid(invoiceId: string, paidAt: number): Promise<boolean> {
    const result = await this.markPaidStatement(invoiceId, paidAt).run();
    return (result.meta.changes ?? 0) > 0;
  }

  /**
   * The statement that records PayPal reversing a payment, unrun, so the webhook can batch it with
   * the audit row. It matches only a row already `paid`: a pending, cancelled, unknown or already
   * reversed invoice changes nothing, so a reversal can never apply to an unpaid invoice and a replay
   * is free. Nothing here touches the boost: a reversal shortens nothing.
   */
  markReversedStatement(invoiceId: string): D1PreparedStatement {
    return this.db.prepare(DONATION_INVOICE_SQL.markReversed).bind(invoiceId);
  }

  /** Mark one paid invoice reversed. True when a paid row moved, false when there was nothing to move. */
  async markReversed(invoiceId: string): Promise<boolean> {
    const result = await this.markReversedStatement(invoiceId).run();
    return (result.meta.changes ?? 0) > 0;
  }

  /**
   * Pending invoices past their expiry at `now`, oldest first, at most `limit`. Only `pending` rows are
   * returned: a paid, reversed or cancelled row is never a candidate for the sweep.
   */
  async expired(now: number, limit: number): Promise<{ invoiceId: string }[]> {
    const result = await this.db.prepare(DONATION_INVOICE_SQL.expired).bind(now, limit).all<{ invoice_id: string }>();
    return result.results.map((row) => ({ invoiceId: row.invoice_id }));
  }

  /**
   * Mark one expired invoice `cancelled`. True when a row moved. It matches only `pending` with
   * `expires_at <= now`, so a paid or reversed row, a live invoice and an unknown id change nothing, and
   * a second call is free. The only writer of `cancelled`: the sweep, after PayPal agreed.
   */
  async markCancelled(invoiceId: string, now: number): Promise<boolean> {
    const result = await this.db.prepare(DONATION_INVOICE_SQL.markCancelled).bind(invoiceId, now).run();
    return (result.meta.changes ?? 0) > 0;
  }

  /**
   * The row this tenant holds for the invoice PayPal calls `invoiceId`, in any status, or null. Scoped to
   * the tenant: another tenant's invoice id, and an id this service never sent, both answer null.
   */
  async byInvoiceId(invoiceId: string, tenantId: string): Promise<DonationInvoiceById | null> {
    const row = await this.db.prepare(DONATION_INVOICE_SQL.byInvoiceId).bind(invoiceId, tenantId).first<{
      invoice_id: string;
      amount: string;
      currency: string;
      status: string;
      paid_at: number | null;
    }>();
    return row === null
      ? null
      : {
          invoiceId: row.invoice_id,
          amount: row.amount,
          currency: row.currency,
          status: row.status,
          paidAt: row.paid_at,
        };
  }

  /**
   * The row this tenant holds for one intent, whatever its status, or null. The key belongs to the tenant:
   * the same key from another tenant is another intent and never matches.
   */
  async forIntent(tenantId: string, idempotencyKey: string): Promise<DonationIntentRow | null> {
    const row = await this.db.prepare(DONATION_INVOICE_SQL.forIntent).bind(tenantId, idempotencyKey).first<{
      invoice_id: string;
      amount: string;
      status: string;
      created_at: number;
      expires_at: number | null;
    }>();
    return row === null
      ? null
      : {
          invoiceId: row.invoice_id,
          amount: row.amount,
          status: row.status,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
        };
  }
}

/**
 * The customer statement's merged view (#171): a PayPal invoice row and a redeemed donation-code row.
 *
 * Both rails carry the same statement instant (`createdAt` for an invoice, `redeemedAt` for a code) and
 * the rail the money arrived through. A code row carries no code id, hash or plaintext: the row is
 * selected by `redeemed_tenant_id`, redeemed only when `redeemed_at` is present, and nothing else from
 * `donation_codes` leaves this mapping. An unredeemed code has no tenant and is absent for everyone; a
 * redeemed code whose tenant row was deleted has `redeemed_tenant_id` set NULL by the schema while its
 * `redeemed_at` stays the truth of the spend, so it belongs to no tenant's history.
 */
export type DonationStatementRail = 'PayPal' | 'code';

export interface DonationStatementPayPalRow {
  rail: 'PayPal';
  invoiceId: string;
  amount: string;
  currency: string;
  status: string;
  createdAt: number;
  paidAt: number | null;
}

export interface DonationStatementCodeRow {
  rail: 'code';
  amount: string;
  currency: string;
  status: 'redeemed';
  redeemedAt: number;
}

export type DonationStatementRow = DonationStatementPayPalRow | DonationStatementCodeRow;

/**
 * A page of the merged statement. `rows` is newest first. Equal-instant rows are one indivisible group:
 * when a page would end in the middle of a group, the whole group is kept so the single sort key (the
 * instant) can be the cursor without skipping or repeating a row. `hasMore` is true only when an older
 * row exists after every row of this page.
 */
export interface DonationStatementPage {
  rows: DonationStatementRow[];
  hasMore: boolean;
}

export const DONATION_STATEMENT_SQL = {
  /**
   * The two rails ordered newest first by the statement instant:
   * `?1` the tenant, `?2` the exclusive upper bound on the instant, `?3` the row count, `?4` the
   * currency of a code row (the code table carries none). `rail_order` puts PayPal before code at one
   * instant; `tie` keeps the order deterministic within a rail without ever leaving the database as a
   * field (`invoice_id` for PayPal, the internal code id only for ordering). `redeemed_at IS NOT NULL`
   * makes the spend, never the tenant reference, the test of whether a code was redeemed.
   */
  page: `
    SELECT
      'PayPal' AS rail,
      invoice_id AS invoice_id,
      amount AS amount,
      currency AS currency,
      status AS status,
      created_at AS instant,
      paid_at AS paid_at,
      NULL AS redeemed_at,
      1 AS rail_order,
      invoice_id AS tie
    FROM donation_invoices
    WHERE tenant_id = ?1 AND created_at < ?2
    UNION ALL
    SELECT
      'code' AS rail,
      NULL AS invoice_id,
      amount AS amount,
      ?4 AS currency,
      'redeemed' AS status,
      redeemed_at AS instant,
      NULL AS paid_at,
      redeemed_at AS redeemed_at,
      0 AS rail_order,
      CAST(id AS TEXT) AS tie
    FROM donation_codes
    WHERE redeemed_tenant_id = ?1 AND redeemed_at IS NOT NULL AND redeemed_at < ?2
    ORDER BY instant DESC, rail_order DESC, tie DESC
    LIMIT ?3
  `,
  /** Every row of one tenant at exactly `?2` (the boundary instant), in the page's own tie order. */
  atInstant: `
    SELECT
      'PayPal' AS rail,
      invoice_id AS invoice_id,
      amount AS amount,
      currency AS currency,
      status AS status,
      created_at AS instant,
      paid_at AS paid_at,
      NULL AS redeemed_at,
      1 AS rail_order,
      invoice_id AS tie
    FROM donation_invoices
    WHERE tenant_id = ?1 AND created_at = ?2
    UNION ALL
    SELECT
      'code' AS rail,
      NULL AS invoice_id,
      amount AS amount,
      ?3 AS currency,
      'redeemed' AS status,
      redeemed_at AS instant,
      NULL AS paid_at,
      redeemed_at AS redeemed_at,
      0 AS rail_order,
      CAST(id AS TEXT) AS tie
    FROM donation_codes
    WHERE redeemed_tenant_id = ?1 AND redeemed_at IS NOT NULL AND redeemed_at = ?2
    ORDER BY rail_order DESC, tie DESC
  `,
  /** `present` when any row of this tenant is strictly older than `?2`, so a next page exists. */
  olderExists: `
    SELECT 1 AS present FROM (
      SELECT created_at AS instant FROM donation_invoices WHERE tenant_id = ?1 AND created_at < ?2
      UNION ALL
      SELECT redeemed_at AS instant FROM donation_codes
        WHERE redeemed_tenant_id = ?1 AND redeemed_at IS NOT NULL AND redeemed_at < ?2
    ) LIMIT 1
  `,
} as const;

interface StatementRawRow {
  rail: string;
  invoice_id: string | null;
  amount: string;
  currency: string;
  status: string;
  instant: number;
  paid_at: number | null;
  redeemed_at: number | null;
}

function statementRow(row: StatementRawRow): DonationStatementRow {
  if (row.rail === 'code') {
    return {
      rail: 'code',
      amount: row.amount,
      currency: row.currency,
      status: 'redeemed',
      redeemedAt: row.instant,
    };
  }
  return {
    rail: 'PayPal',
    invoiceId: row.invoice_id ?? '',
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    createdAt: row.instant,
    paidAt: row.paid_at,
  };
}

function statementInstant(row: DonationStatementRow): number {
  return row.rail === 'code' ? row.redeemedAt : row.createdAt;
}

export class DonationStatementRepository {
  constructor(private readonly db: D1Database) {}

  /**
   * One page of the tenant's merged history, strictly older than `before` when one is given, newest
   * first. The single sort key is the statement instant; equal instants are never split across a page
   * boundary (see `DonationStatementPage`). Reading it selects no payer, address, fee, total or any
   * form of a donation code.
   */
  async listForTenant(tenantId: string, before: number | null, limit: number): Promise<DonationStatementPage> {
    if (limit < 1) return { rows: [], hasMore: false };
    const result = await this.db
      .prepare(DONATION_STATEMENT_SQL.page)
      .bind(tenantId, before ?? Number.MAX_SAFE_INTEGER, limit + 1, DONATION_CURRENCY)
      .all<StatementRawRow>();
    const rows = result.results.map(statementRow);
    if (rows.length <= limit) return { rows, hasMore: false };

    const page = rows.slice(0, limit);
    const extra = rows[limit];
    const boundaryRow = page.at(-1);
    if (extra === undefined || boundaryRow === undefined) return { rows: page, hasMore: false };

    const boundary = statementInstant(boundaryRow);
    if (statementInstant(extra) < boundary) return { rows: page, hasMore: true };

    const atInstant = await this.db
      .prepare(DONATION_STATEMENT_SQL.atInstant)
      .bind(tenantId, boundary, DONATION_CURRENCY)
      .all<StatementRawRow>();
    const group = atInstant.results.map(statementRow);
    const older = await this.db
      .prepare(DONATION_STATEMENT_SQL.olderExists)
      .bind(tenantId, boundary)
      .first<{ present: number }>();
    return {
      rows: [...page.filter((row) => statementInstant(row) > boundary), ...group],
      hasMore: older !== null,
    };
  }
}
