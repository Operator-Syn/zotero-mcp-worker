/**
 * The Connect routes of `apps/mcp`, as the page uses them.
 *
 * Every call is `credentials: 'include'` (the session cookie is the credential) with an explicit
 * `Accept: application/json`, and none has a query string: the Zotero key travels once, in the body of one `POST`, and
 * this module never keeps it. It is an argument, then it is in flight, then it is gone.
 *
 * An error is the server's own `{"error": "..."}` text, unchanged. The only words written here are for the two
 * cases the server cannot speak in: the request never completed, or the answer was not the shape the route promises.
 */

import { isReceiptId } from '~/lib/payments';

export interface WriteScopeWarning {
  readonly code: 'write_scope';
  readonly scope: 'user' | 'groups';
  readonly count: number;
}

export interface Permissions {
  readonly user: {
    readonly library: boolean;
    readonly write: boolean;
    readonly files: boolean;
    readonly notes: boolean;
  };
  /** Zotero's group grants by group id; `all` is its wildcard. */
  readonly groups: Readonly<Record<string, { readonly library: boolean; readonly write: boolean }>>;
  /** Present only when the server derived it. A missing field is not "all good"; it is no claim. */
  readonly canWrite?: boolean;
  /** Present only when something can write. */
  readonly warning?: WriteScopeWarning;
}

export interface Library {
  readonly type: 'user' | 'group';
  readonly id: string;
  readonly name: string;
  readonly permissions: { readonly library: boolean; readonly write: boolean };
}

export interface Account {
  /**
   * The address Google signed this person in with, so the page can say whose
   * account it is showing. Null when the account carries no address; the page then
   * says nothing rather than guessing.
   */
  readonly email: string | null;
  readonly zoteroUserId: string;
  /** Null when the server could not read the stored key: `error` then says why. */
  readonly permissions: Permissions | null;
  /** Null when the list was not delivered; absent is not the same as empty. */
  readonly libraries: readonly Library[] | null;
  /** The server's own words about a key it stores but cannot use, or about a list it could not fetch. */
  readonly error: string | null;
}

export type StateResult =
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'no-key'; readonly email: string | null }
  | { readonly kind: 'connected'; readonly account: Account }
  /** The account is inside its 7-day deletion grace period; only the pending notice, cancel and sign-out are shown. */
  | {
      readonly kind: 'pending';
      readonly email: string | null;
      readonly requestedAt: string;
      readonly scheduledFor: string;
    }
  /** The operator paused this account. `reason` is the server's own sentence; `suspendedAt` is an ISO instant or null. */
  | {
      readonly kind: 'suspended';
      readonly reason: string;
      readonly suspendedAt: string | null;
      readonly email: string | null;
    }
  | { readonly kind: 'failed'; readonly message: string };

export type DeleteAccountResult =
  | { readonly kind: 'scheduled'; readonly requestedAt: string; readonly scheduledFor: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'signed-out'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

export type SubmitResult =
  | { readonly kind: 'connected'; readonly zoteroUserId: string; readonly permissions: Permissions }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'signed-out'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

export type DisconnectResult =
  | { readonly kind: 'disconnected' }
  | { readonly kind: 'signed-out'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

export type SignOutResult = { readonly kind: 'signed-out' } | { readonly kind: 'failed'; readonly message: string };

/**
 * The signed-in person's daily allowance, exactly as `GET /connect/usage` answers it. `limit`, `used` and `remaining`
 * are in requests (a scanned page is worth `pages * 20` of them); `readCalls` and `pages` are what was spent, apart;
 * `pagesRemaining` is whole scanned pages left. `resetAt` is an ISO instant; `boostUntil` is epoch milliseconds, or
 * null when never boosted.
 */
export interface Usage {
  readonly limit: number;
  readonly used: number;
  readonly readCalls: number;
  readonly pages: number;
  readonly remaining: number;
  readonly pagesRemaining: number;
  readonly resetAt: string;
  readonly boostUntil: number | null;
}

/** One of the signed-in person's access tokens as the server lists it. It never carries the token or its hash. */
export interface AccessToken {
  readonly id: string;
  readonly label: string;
  /** An ISO instant. */
  readonly createdAt: string;
  /** Epoch milliseconds, accurate to within the hour, or null when it has never been used. */
  readonly lastUsedAt: number | null;
}

/** A token just made. `token` is the only copy there will ever be: the server keeps a hash. */
export interface CreatedAccessToken extends AccessToken {
  readonly token: string;
}

export type TokenListResult =
  | {
      readonly kind: 'listed';
      /** False when no key is connected, so none can be made. */
      readonly connected: boolean;
      readonly tokens: readonly AccessToken[];
      readonly limit: number;
    }
  | { readonly kind: 'signed-out'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

export type TokenCreateResult =
  | { readonly kind: 'created'; readonly created: CreatedAccessToken }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'signed-out'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

export type TokenRevokeResult =
  | { readonly kind: 'revoked' }
  | { readonly kind: 'gone'; readonly message: string }
  | { readonly kind: 'signed-out'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * What became of the invoice an intent asked for (issue #165).
 *
 * `pending` is the one status with somewhere to pay. `paid`, `reversed` and `cancelled` are invoices that are already
 * over, so the route sends no `payUrl` with them and this client carries none on: an address that takes no money is
 * worse than no address at all.
 */
export type DonateStatus = 'pending' | 'paid' | 'reversed' | 'cancelled';

/**
 * What came of asking `POST /connect/donate` for an invoice.
 *
 * The route answers the invoice an intent already has rather than making a second one, and `reused` says so. For
 * `pending` that is ordinary success, not an error: the person pays the same way. For the settled statuses it is the
 * answer to a retried intent, and `payUrl` is absent because the money has already moved, or the link expired.
 */
export type DonateResult =
  | {
      readonly kind: 'started';
      readonly status: 'pending';
      /** The address the person pays at, exactly as the route returned it. */
      readonly payUrl: string;
      readonly reused: boolean;
    }
  | { readonly kind: 'started'; readonly status: 'paid' | 'reversed' | 'cancelled'; readonly reused: boolean }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'signed-out'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * What came of spending a donation code (`POST /connect/donate/redeem`). `amount` is the exact decimal string the code
 * was worth and `boostUntil` is the epoch millisecond the boost now runs to, both as the route answered them. A
 * `refused` code is a `400` or `422`, whose sentence is the route's own and which keeps the code unspent.
 */
export type RedeemResult =
  | { readonly kind: 'redeemed'; readonly amount: string; readonly boostUntil: number }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'signed-out'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * One row of the statement, exactly as `GET /connect/payments` answers it. The rail says how the money arrived:
 * a `PayPal` row is an invoice (`invoiceId`, `createdAt`, `paidAt`), while a `code` row is a redeemed donation code
 * (`redeemedAt` and no code identity of any kind). `status` is the server's word and is kept as a string on purpose:
 * the page maps the ones it knows and says something neutral about the rest. `amount` is the exact decimal string the
 * row carries; `days` is what the row bought, from the server's constant.
 */
export type Payment =
  | {
      readonly rail: 'PayPal';
      readonly invoiceId: string;
      readonly amount: string;
      readonly currency: string;
      readonly status: string;
      readonly createdAt: number;
      readonly paidAt: number | null;
      readonly days: number;
    }
  | {
      readonly rail: 'code';
      readonly amount: string;
      readonly currency: string;
      readonly status: string;
      readonly redeemedAt: number;
      readonly days: number;
    };

/** `nextCursor` is the statement instant to ask for the next page with, or null when this was the last. */
export type PaymentsResult =
  | {
      readonly kind: 'listed';
      readonly payments: readonly Payment[];
      readonly nextCursor: string | null;
      /** Whose statement it is, so the page can name the account. Null when the server sent none. */
      readonly email: string | null;
    }
  | { readonly kind: 'signed-out'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

/** One transaction, as `GET /connect/payments/{invoiceId}` answers it: a PayPal row of the statement, and nothing more. */
export interface Receipt {
  readonly invoiceId: string;
  readonly amount: string;
  readonly currency: string;
  readonly status: string;
  readonly createdAt: number;
  readonly paidAt: number | null;
  readonly days: number;
}

export type ReceiptResult =
  | { readonly kind: 'found'; readonly receipt: Receipt }
  /** Unknown, malformed or someone else's: the server answers all three the same way, and so does this. */
  | { readonly kind: 'gone'; readonly message: string }
  | { readonly kind: 'signed-out'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string };

export interface ConnectApi {
  state(): Promise<StateResult>;
  /**
   * Reads the meter. It resolves with the answer or rejects with an `Error` whose message is the server's own
   * `{"error"}` text (or one of the two sentences this page writes itself), because a query library needs a thrown
   * error to know the call failed. Reading the meter charges nothing.
   */
  getUsage(): Promise<Usage>;
  /** The key is posted in the request body and nowhere else. */
  submitKey(key: string): Promise<SubmitResult>;
  disconnect(): Promise<DisconnectResult>;
  /** Ends the session on the server and clears the cookie. The stored key is not touched. */
  signOut(): Promise<SignOutResult>;
  /** Schedules the account's deletion and ends every session and connected agent's access. */
  requestDeletion(): Promise<DeleteAccountResult>;
  /** Cancels a pending deletion from the signed-in pending session. */
  cancelDeletion(): Promise<DeleteAccountResult>;
  /** The access tokens of the signed-in person. Never the tokens themselves: those were shown once, when made. */
  listTokens(): Promise<TokenListResult>;
  /** Makes one. The token is in the answer and nowhere else, and this client keeps no copy. */
  createToken(label: string): Promise<TokenCreateResult>;
  /** Revokes one of the person's own tokens; it stops working at once. */
  revokeToken(id: string): Promise<TokenRevokeResult>;
  /**
   * Asks the Worker for one donation invoice, posting `amount` as the exact string it was given and `idempotencyKey` as
   * the identity of the intent behind the press. The same key answers the same invoice, whatever became of it, so a
   * retry never makes a second one and a new press always can; the answer says which status that invoice is in.
   */
  donate(amount: string, idempotencyKey: string): Promise<DonateResult>;
  /**
   * Spends a donation code the person was given. The code is posted in the request body and nowhere else, and this
   * client keeps no copy: it is an argument, then it is in flight, then it is gone.
   */
  redeem(code: string): Promise<RedeemResult>;
  /**
   * The person's own donations, newest first. With no argument it asks for the first page; `before` is the `nextCursor`
   * the previous answer carried, the one value in this client that rides in a query string (a number the server issued,
   * never a key or anything typed).
   */
  getPayments(before?: string): Promise<PaymentsResult>;
  /** One of the person's own transactions, for its receipt. A path segment, never a query string. */
  getReceipt(invoiceId: string): Promise<ReceiptResult>;
}

type Reply = { readonly status: number; readonly body: unknown } | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function serverMessage(reply: NonNullable<Reply>): string {
  if (isRecord(reply.body) && typeof reply.body.error === 'string' && reply.body.error !== '') return reply.body.error;
  return `The server answered with status ${reply.status} and no message.`;
}

function parseWarning(raw: unknown): WriteScopeWarning | undefined {
  if (!isRecord(raw) || raw.code !== 'write_scope') return undefined;
  const scope = raw.scope === 'user' || raw.scope === 'groups' ? raw.scope : null;
  if (scope === null || typeof raw.count !== 'number' || !Number.isInteger(raw.count) || raw.count < 1)
    return undefined;
  return { code: 'write_scope', scope, count: raw.count };
}

function parsePermissions(raw: unknown): Permissions | null {
  if (!isRecord(raw) || !isRecord(raw.user)) return null;
  const groups: Record<string, { library: boolean; write: boolean }> = {};
  if (isRecord(raw.groups)) {
    for (const [id, value] of Object.entries(raw.groups)) {
      if (isRecord(value)) groups[id] = { library: value.library === true, write: value.write === true };
    }
  }
  const user = {
    library: raw.user.library === true,
    write: raw.user.write === true,
    files: raw.user.files === true,
    notes: raw.user.notes === true,
  };
  const warning = parseWarning(raw.warning);
  return {
    user,
    groups,
    ...(typeof raw.canWrite === 'boolean' ? { canWrite: raw.canWrite } : {}),
    ...(warning === undefined ? {} : { warning }),
  };
}

function parseLibraries(raw: unknown): Library[] | null {
  if (!Array.isArray(raw)) return null;
  const libraries: Library[] = [];
  for (const row of raw as unknown[]) {
    if (!isRecord(row) || (row.type !== 'user' && row.type !== 'group') || typeof row.id !== 'string') continue;
    const permissions = isRecord(row.permissions) ? row.permissions : {};
    libraries.push({
      type: row.type,
      id: row.id,
      name: typeof row.name === 'string' ? row.name : '',
      permissions: { library: permissions.library === true, write: permissions.write === true },
    });
  }
  return libraries;
}

const UNREADABLE = 'The server answered, but not in a shape this page can read.';

/** The one PayPal sandbox host, which only the local and dev build may send a person to (issue #205). */
const PAYPAL_SANDBOX_HOST = 'www.sandbox.paypal.com';

/**
 * Whether a `payUrl` is one this page may send a person to.
 *
 * The route answers PayPal's own payer view, so the address must be `https` on `paypal.com` or one of its subdomains.
 * The sandbox host is a PayPal host too, but a production page must not send anyone to it, so it is allowed only where
 * `import.meta.env.DEV` is true. Anything else would be handed to `location.assign`, where a `javascript:` string runs.
 */
function isPayableUrl(value: string): boolean {
  if (value === '') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname;
  if (host === 'sandbox.paypal.com' || host.endsWith('.sandbox.paypal.com')) {
    return host === PAYPAL_SANDBOX_HOST && import.meta.env.DEV;
  }
  return host === 'paypal.com' || host.endsWith('.paypal.com');
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseUsage(body: unknown): Usage | null {
  if (!isRecord(body)) return null;
  const { limit, used, readCalls, pages, remaining, pagesRemaining, resetAt, boostUntil } = body;
  if (!isCount(limit) || !isCount(used) || !isCount(readCalls)) return null;
  if (!isCount(pages) || !isCount(remaining) || !isCount(pagesRemaining)) return null;
  if (typeof resetAt !== 'string' || Number.isNaN(Date.parse(resetAt))) return null;
  if (boostUntil !== null && (typeof boostUntil !== 'number' || !Number.isFinite(boostUntil))) return null;
  return { limit, used, readCalls, pages, remaining, pagesRemaining, resetAt, boostUntil };
}

function parsePayment(raw: unknown): Payment | null {
  if (!isRecord(raw)) return null;
  const { rail, amount, currency, status, days } = raw;
  if (typeof amount !== 'string' || typeof currency !== 'string' || typeof status !== 'string' || !isCount(days))
    return null;
  if (rail === 'code') {
    const { redeemedAt } = raw;
    if (!isCount(redeemedAt)) return null;
    return { rail: 'code', amount, currency, status, redeemedAt, days };
  }
  if (rail === 'PayPal') {
    const { invoiceId, createdAt, paidAt } = raw;
    if (typeof invoiceId !== 'string' || !isCount(createdAt)) return null;
    if (paidAt !== null && !isCount(paidAt)) return null;
    return { rail: 'PayPal', invoiceId, amount, currency, status, createdAt, paidAt, days };
  }
  return null;
}

function parseReceipt(raw: unknown): Receipt | null {
  if (!isRecord(raw)) return null;
  const { invoiceId, amount, currency, status, createdAt, paidAt, days } = raw;
  if (typeof invoiceId !== 'string' || typeof amount !== 'string' || typeof currency !== 'string') return null;
  if (typeof status !== 'string' || !isCount(createdAt) || !isCount(days)) return null;
  if (paidAt !== null && !isCount(paidAt)) return null;
  return { invoiceId, amount, currency, status, createdAt, paidAt, days };
}

function parsePayments(body: unknown): PaymentsResult {
  if (!isRecord(body) || !Array.isArray(body.payments)) return { kind: 'failed', message: UNREADABLE };
  const nextCursor = body.nextCursor;
  if (nextCursor !== null && typeof nextCursor !== 'string') return { kind: 'failed', message: UNREADABLE };
  const payments: Payment[] = [];
  for (const row of body.payments as unknown[]) {
    const payment = parsePayment(row);
    if (payment === null) return { kind: 'failed', message: UNREADABLE };
    payments.push(payment);
  }
  return { kind: 'listed', payments, nextCursor, email: signedInEmail(body) };
}

function parseToken(raw: unknown): AccessToken | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.label !== 'string') return null;
  if (typeof raw.createdAt !== 'string' || Number.isNaN(Date.parse(raw.createdAt))) return null;
  if (raw.lastUsedAt !== null && (typeof raw.lastUsedAt !== 'number' || !Number.isFinite(raw.lastUsedAt))) return null;
  return { id: raw.id, label: raw.label, createdAt: raw.createdAt, lastUsedAt: raw.lastUsedAt };
}

function parseTokenList(body: unknown): TokenListResult {
  if (!isRecord(body) || typeof body.connected !== 'boolean' || !Array.isArray(body.tokens)) {
    return { kind: 'failed', message: UNREADABLE };
  }
  if (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1) {
    return { kind: 'failed', message: UNREADABLE };
  }
  const tokens: AccessToken[] = [];
  for (const row of body.tokens as unknown[]) {
    const token = parseToken(row);
    if (token === null) return { kind: 'failed', message: UNREADABLE };
    tokens.push(token);
  }
  return { kind: 'listed', connected: body.connected, tokens, limit: body.limit };
}

/**
 * `admitted` is not read: the beta is open, so no server sends it and no answer here may be narrowed by it. A server
 * that still sends `admitted: false` is one this page has outlived, and its own refusal would carry the reason.
 */
/**
 * The address the server reports for the signed-in account, or null. Absent on an
 * older Worker, which is why this never fails the parse: a page that has outlived
 * its server should lose a line, not the whole view.
 */
function signedInEmail(body: unknown): string | null {
  if (!isRecord(body) || !isRecord(body.account)) return null;
  const email = body.account.email;
  return typeof email === 'string' && email !== '' ? email : null;
}

function parseState(body: unknown): StateResult {
  if (!isRecord(body)) return { kind: 'failed', message: UNREADABLE };
  if (body.pendingDeletion === true) {
    const { requestedAt, scheduledFor } = body;
    if (typeof requestedAt !== 'string' || Number.isNaN(Date.parse(requestedAt))) {
      return { kind: 'failed', message: UNREADABLE };
    }
    if (typeof scheduledFor !== 'string' || Number.isNaN(Date.parse(scheduledFor))) {
      return { kind: 'failed', message: UNREADABLE };
    }
    return { kind: 'pending', email: signedInEmail(body), requestedAt, scheduledFor };
  }
  if (typeof body.connected !== 'boolean') return { kind: 'failed', message: UNREADABLE };
  if (body.suspended === true) {
    if (typeof body.reason !== 'string') return { kind: 'failed', message: UNREADABLE };
    return {
      kind: 'suspended',
      reason: body.reason,
      suspendedAt: typeof body.suspendedAt === 'string' ? body.suspendedAt : null,
      email: signedInEmail(body),
    };
  }
  if (!body.connected) return { kind: 'no-key', email: signedInEmail(body) };
  if (typeof body.zoteroUserId !== 'string') return { kind: 'failed', message: UNREADABLE };
  return {
    kind: 'connected',
    account: {
      email: signedInEmail(body),
      zoteroUserId: body.zoteroUserId,
      permissions: parsePermissions(body.permissions),
      libraries: parseLibraries(body.libraries),
      error: typeof body.error === 'string' ? body.error : null,
    },
  };
}

/**
 * The client. `fetchImpl` is looked up at call time, never captured, so a test (or a runtime) that replaces
 * `globalThis.fetch` is honoured.
 */
export function createConnectApi(mcpOrigin: string, fetchImpl?: typeof fetch): ConnectApi {
  const send = fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

  async function call(path: string, method: 'GET' | 'POST' | 'DELETE', body?: unknown): Promise<Reply> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      const response = await send(new URL(path, mcpOrigin).toString(), {
        method,
        headers,
        credentials: 'include',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch {
        // A body that is not JSON is reported by status below.
      }
      return { status: response.status, body: parsed };
    } catch {
      return null;
    }
  }

  return {
    async state() {
      const reply = await call('/connect/state', 'GET');
      if (reply === null) return { kind: 'failed', message: 'The server could not be reached.' };
      if (reply.status === 401) return { kind: 'signed-out' };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };
      return parseState(reply.body);
    },

    async getUsage() {
      const reply = await call('/connect/usage', 'GET');
      if (reply === null) throw new Error('The request did not complete, so the usage is not known.');
      if (reply.status !== 200) throw new Error(serverMessage(reply));
      const usage = parseUsage(reply.body);
      if (usage === null) throw new Error(UNREADABLE);
      return usage;
    },

    async submitKey(key) {
      const reply = await call('/connect/key', 'POST', { key });
      if (reply === null) {
        return {
          kind: 'failed',
          message: 'The request did not complete, so it is not known whether the key was stored. Reload to check.',
        };
      }
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status === 400 || reply.status === 422) return { kind: 'refused', message: serverMessage(reply) };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };

      const body = reply.body;
      const permissions = isRecord(body) ? parsePermissions(body.permissions) : null;
      if (!isRecord(body) || body.connected !== true || typeof body.zoteroUserId !== 'string' || permissions === null) {
        return { kind: 'failed', message: UNREADABLE };
      }
      return { kind: 'connected', zoteroUserId: body.zoteroUserId, permissions };
    },

    async disconnect() {
      const reply = await call('/connect/disconnect', 'POST');
      if (reply === null) {
        return {
          kind: 'failed',
          message: 'The request did not complete, so it is not known whether the key was removed. Reload to check.',
        };
      }
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };
      return { kind: 'disconnected' };
    },

    async listTokens() {
      const reply = await call('/connect/tokens', 'GET');
      if (reply === null) return { kind: 'failed', message: 'The server could not be reached.' };
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };
      return parseTokenList(reply.body);
    },

    async createToken(label) {
      const reply = await call('/connect/tokens/create', 'POST', { label });
      if (reply === null) {
        return {
          kind: 'failed',
          message: 'The request did not complete, so it is not known whether a token was made. Reload to check.',
        };
      }
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status === 400 || reply.status === 422) return { kind: 'refused', message: serverMessage(reply) };
      if (reply.status !== 201 && reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };

      const token = parseToken(reply.body);
      const secret = isRecord(reply.body) ? reply.body.token : undefined;
      if (token === null || typeof secret !== 'string' || secret === '') return { kind: 'failed', message: UNREADABLE };
      return { kind: 'created', created: { ...token, token: secret } };
    },

    async revokeToken(id) {
      const reply = await call('/connect/tokens/revoke', 'POST', { id });
      if (reply === null) {
        return {
          kind: 'failed',
          message: 'The request did not complete, so it is not known whether the token was revoked. Reload to check.',
        };
      }
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status === 404) return { kind: 'gone', message: serverMessage(reply) };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };
      return { kind: 'revoked' };
    },

    async donate(amount, idempotencyKey) {
      const reply = await call('/connect/donate', 'POST', { amount, idempotencyKey });
      if (reply === null) {
        return {
          kind: 'failed',
          message: 'The request did not complete, so it is not known whether an invoice was started. Try again.',
        };
      }
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status === 422) return { kind: 'refused', message: serverMessage(reply) };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };

      const body = reply.body;
      const status = isRecord(body) ? body.status : undefined;
      const reused = isRecord(body) ? body.reused : undefined;
      if (typeof reused !== 'boolean') return { kind: 'failed', message: UNREADABLE };

      // A pending invoice has somewhere to pay, and the address is checked before it can reach `location.assign`, where a
      // `javascript:` string runs.
      if (status === 'pending') {
        const payUrl = isRecord(body) ? body.payUrl : undefined;
        if (typeof payUrl !== 'string' || !isPayableUrl(payUrl)) return { kind: 'failed', message: UNREADABLE };
        return { kind: 'started', status, payUrl, reused };
      }
      // An invoice that is already over carries no address on purpose, and a status this page does not know is not one it
      // can describe: presenting either as payable is how a spent invoice gets handed to someone as if it could be paid.
      if (status === 'paid' || status === 'reversed' || status === 'cancelled')
        return { kind: 'started', status, reused };
      return { kind: 'failed', message: UNREADABLE };
    },

    async redeem(code) {
      const reply = await call('/connect/donate/redeem', 'POST', { code });
      if (reply === null) {
        return {
          kind: 'failed',
          message:
            'The request did not complete, so it is not known whether the code was spent. Check your payments, then try again.',
        };
      }
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status === 400 || reply.status === 422) return { kind: 'refused', message: serverMessage(reply) };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };

      const body = reply.body;
      if (!isRecord(body) || typeof body.amount !== 'string' || body.amount === '' || !isCount(body.boostUntil)) {
        return { kind: 'failed', message: UNREADABLE };
      }
      return { kind: 'redeemed', amount: body.amount, boostUntil: body.boostUntil };
    },

    async getPayments(before) {
      // The cursor is a whole number the server issued. Anything else is not sent, so a query string here can carry
      // nothing but that.
      const cursor = before !== undefined && /^[0-9]{1,16}$/.test(before) ? `?before=${before}` : '';
      const reply = await call(`/connect/payments${cursor}`, 'GET');
      if (reply === null) return { kind: 'failed', message: 'The server could not be reached.' };
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };
      return parsePayments(reply.body);
    },

    async getReceipt(invoiceId) {
      // Refused before any request: an id that is not one shape this page builds is not a receipt it can ask for.
      if (!isReceiptId(invoiceId)) return { kind: 'gone', message: 'There is no receipt at that address.' };
      const reply = await call(`/connect/payments/${encodeURIComponent(invoiceId)}`, 'GET');
      if (reply === null) return { kind: 'failed', message: 'The server could not be reached.' };
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status === 404) return { kind: 'gone', message: serverMessage(reply) };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };
      const receipt = parseReceipt(reply.body);
      return receipt === null ? { kind: 'failed', message: UNREADABLE } : { kind: 'found', receipt };
    },

    async signOut() {
      const reply = await call('/connect/signout', 'POST');
      if (reply === null) {
        return {
          kind: 'failed',
          message: 'The request did not complete, so it is not known whether you were signed out. Reload to check.',
        };
      }
      // A 401 means there was no session to end, which is what signing out was asking for.
      if (reply.status === 401) return { kind: 'signed-out' };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };
      return { kind: 'signed-out' };
    },

    async requestDeletion() {
      const reply = await call('/connect/account/deletion', 'POST');
      if (reply === null) {
        return {
          kind: 'failed',
          message: 'The request did not complete, so it is not known whether deletion was scheduled. Reload to check.',
        };
      }
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };
      const body = reply.body;
      if (!isRecord(body) || body.pendingDeletion !== true) return { kind: 'failed', message: UNREADABLE };
      if (typeof body.requestedAt !== 'string' || Number.isNaN(Date.parse(body.requestedAt))) {
        return { kind: 'failed', message: UNREADABLE };
      }
      if (typeof body.scheduledFor !== 'string' || Number.isNaN(Date.parse(body.scheduledFor))) {
        return { kind: 'failed', message: UNREADABLE };
      }
      return { kind: 'scheduled', requestedAt: body.requestedAt, scheduledFor: body.scheduledFor };
    },

    async cancelDeletion() {
      const reply = await call('/connect/account/deletion', 'DELETE');
      if (reply === null) {
        return {
          kind: 'failed',
          message:
            'The request did not complete, so it is not known whether the deletion was cancelled. Reload to check.',
        };
      }
      if (reply.status === 401) return { kind: 'signed-out', message: serverMessage(reply) };
      if (reply.status !== 200) return { kind: 'failed', message: serverMessage(reply) };
      if (!isRecord(reply.body) || reply.body.pendingDeletion !== false) return { kind: 'failed', message: UNREADABLE };
      return { kind: 'cancelled' };
    },
  };
}
