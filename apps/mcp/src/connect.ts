/**
 * The Connect key surface: the three routes that receive, read and remove a
 * customer's own Zotero Web API key.
 *
 * This Worker is the only one holding `ZOTERO_KEYRING`, so it is the only one
 * that may receive a key, encrypt one or decrypt one. `apps/auth` signs the
 * person in and stores an opaque session id; this module reads that cookie and
 * asks the authorization Worker over the `AUTH` binding which account it names.
 * The cookie value itself is never trusted as an account.
 *
 * The key is sent to Zotero in an `Authorization` header only, is never put in
 * a URL, is never logged, and leaves this module only as AES-GCM ciphertext.
 * Responses carry the permissions and library names Zotero reports, never the
 * key.
 *
 * These routes are not behind the OAuth resource server and not behind
 * `TENANCY_MODE`: a person with a browser session is the credential.
 */

import {
  ACCESS_TOKEN_LIMIT,
  AccountDeletionRepository,
  type AuditAction,
  AuditRepository,
  allowedDashboardOrigin,
  BOOST_DURATION_DAYS,
  consumeRate,
  DONATION_CURRENCY,
  DONATION_INVOICE_TTL_MS,
  DONATION_MAX_AMOUNT,
  DONATION_MIN_AMOUNT,
  DonationCodeRepository,
  type DonationIntentRow,
  DonationInvoiceRepository,
  DonationStatementRepository,
  dashboardPreflight,
  decryptKey,
  donationAmountAccepted,
  donationIdempotencyKeyAccepted,
  donationInvoice,
  effectiveLimits,
  encryptKey,
  FileLinksRepository,
  hashDonationCodeInput,
  longDate,
  type MasterKeyring,
  SQL,
  sendMail,
  type Tenant,
  TenantsRepository,
  USAGE_RENDER_WEIGHT,
  usageReset,
  usageToday,
  utcDate,
  withDashboardCors,
} from '@zmcp/core';
import { deleteTenantCopies, tenantNamespace } from '@zmcp/mcp-core';
import { revokeConnectedAccess } from './account-deletion';
import { accessToken, createInvoice, PayPalError, readInvoice, recipientViewUrl, sendInvoice } from './paypal';
import { admitIfNeeded, parseKeyring, sha256Hex } from './principal';

const ZOTERO_API = 'https://api.zotero.org';
const ZOTERO_API_VERSION = '3';
const CONNECT_SESSION_COOKIE = 'connect_session';
/** The one sentence every refused pending-deletion route answers with (issue #324). */
export const PENDING_DELETION_REFUSAL =
  'This account is scheduled for deletion. Sign in on the Connect page and cancel the deletion first.';

/** Zotero keys are short alphanumeric strings; anything else is not submitted. */
const KEY_SHAPE = /^[A-Za-z0-9]{1,128}$/;

/**
 * The account's tenant is resolved by the same lookup the tenant gate uses. One
 * account owns one tenant today; the order is deterministic rather than
 * guessing. `@zmcp/core` has no by-account accessor, and this slice may not add
 * one.
 */
const TENANT_ID_BY_ACCOUNT = `
  SELECT id FROM tenants WHERE account_id = ? ORDER BY created_at ASC, id ASC LIMIT 1
`;

/**
 * The address `POST /connect/donate` mails its invoice to. It comes from the
 * account row, never from the request: an endpoint that sends a PayPal invoice
 * to whatever address a body names is a spam cannon wearing the business name.
 */
const ACCOUNT_EMAIL = 'SELECT email FROM accounts WHERE id = ?';

/** The authorization Worker's RPC surface for this module. */
interface ConnectAuthBinding {
  validateConnectSession(sessionId: string): Promise<{ accountId: number } | null>;
  /** Deletes the session's record; an unknown id is a quiet no-op. */
  endConnectSession(sessionId: string): Promise<void>;
  /** Revokes every OAuth grant for the account (issue #324). */
  revokeAccountGrants(accountId: number): Promise<number>;
  /** Ends every Connect session for the account and leaves the pending KV marker. */
  endAccountSessions(accountId: number): Promise<void>;
  /** Removes the pending KV marker after a cancel or a purge. */
  clearAccountPending(accountId: number): Promise<void>;
}

export interface ZoteroPermissions {
  user: { library: boolean; write: boolean; files: boolean; notes: boolean };
  groups: Record<string, { library: boolean; write: boolean }>;
}

/** The one alarm a stored key can raise: it can write somewhere. */
export interface WriteScopeWarning {
  readonly code: 'write_scope';
  readonly scope: 'user' | 'groups';
  readonly count: number;
}

export interface PermissionsSummary extends ZoteroPermissions {
  readonly canWrite: boolean;
  /** Absent when nothing can write: no alarm, and no reassurance badge either. */
  readonly warning?: WriteScopeWarning;
}

interface LibrarySummary {
  type: 'user' | 'group';
  id: string;
  name: string;
  permissions: { library: boolean; write: boolean; files?: boolean; notes?: boolean };
}

type KeyLookup =
  | { ok: true; userID: string; username: string; permissions: ZoteroPermissions }
  | { ok: false; kind: 'rejected' | 'malformed' }
  | { ok: false; kind: 'rate_limited'; retryAfter: string | null }
  | { ok: false; kind: 'unavailable'; status: number | null; cause: string };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

function textResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function methodNotAllowed(allow: string): Response {
  return new Response('Method not allowed', {
    status: 405,
    headers: { allow, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The session id this request carries, or null. */
function sessionId(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (header === null || header === '') return null;
  for (const part of header.split(';')) {
    const equals = part.indexOf('=');
    if (equals === -1) continue;
    if (part.slice(0, equals).trim() !== CONNECT_SESSION_COOKIE) continue;
    const value = part.slice(equals + 1).trim();
    return value === '' ? null : value;
  }
  return null;
}

/** The 403 every Connect route except state, sign-out, cancel and the request itself answers while a deletion is pending. */
async function pendingDeletionRefusal(env: Env, accountId: number): Promise<Response | null> {
  const state = await new AccountDeletionRepository(env.DB).state(accountId);
  if (state === null) return null;
  return json({ error: PENDING_DELETION_REFUSAL }, 403);
}

/** The authorization Worker could not say whether a session is live. That is not a sign-out: the answer is `503`. */
class SessionCheckUnavailable extends Error {}

/**
 * The account behind the browser session, or null. An absent cookie is `null`
 * without asking `AUTH`; an id that Worker does not know or that has expired is
 * also `null`, and both callers answer `401`. A failed call to `AUTH` (its KV and
 * D1 both refused, or the binding is down) throws `SessionCheckUnavailable`,
 * which `handleConnect` answers as `503` with `Retry-After`, because a person
 * whose session could not be checked has not been signed out.
 */
async function connectedAccount(request: Request, env: Env): Promise<number | null> {
  const id = sessionId(request);
  if (id === null) return null;

  const binding = env.AUTH as unknown as ConnectAuthBinding;
  let session: { accountId: number } | null;
  try {
    session = await binding.validateConnectSession(id);
  } catch (error) {
    console.error('connect: the session check failed', error);
    throw new SessionCheckUnavailable('The session could not be checked');
  }
  if (session === null) return null;
  if (!Number.isSafeInteger(session.accountId) || session.accountId < 1) return null;
  return session.accountId;
}

/**
 * The key's grants plus the one conclusion the page needs. The scope is named
 * because "your personal library" and "three group libraries" are different
 * alarms; the personal library wins when both are true.
 */
function summarizePermissions(permissions: ZoteroPermissions): PermissionsSummary {
  const groups = Object.values(permissions.groups).filter((group) => group.write).length;
  if (!permissions.user.write && groups === 0) return { ...permissions, canWrite: false };
  if (permissions.user.write) {
    return {
      ...permissions,
      canWrite: true,
      warning: { code: 'write_scope', scope: 'user', count: 1 },
    };
  }
  return {
    ...permissions,
    canWrite: true,
    warning: { code: 'write_scope', scope: 'groups', count: groups },
  };
}

/** The stored `access` object, or null when the row predates it or it cannot be read. */
function recordedPermissions(raw: string | null): ZoteroPermissions | null {
  if (raw === null) return null;
  try {
    return permissionsFrom(JSON.parse(raw));
  } catch {
    return null;
  }
}

function permissionsFrom(raw: unknown): ZoteroPermissions {
  const access = asRecord(raw);
  const user = asRecord(access?.user);
  const rawGroups = asRecord(access?.groups);
  const groups: Record<string, { library: boolean; write: boolean }> = {};
  if (rawGroups !== null) {
    for (const [id, value] of Object.entries(rawGroups)) {
      const entry = asRecord(value);
      groups[id] = { library: entry?.library === true, write: entry?.write === true };
    }
  }
  return {
    user: {
      library: user?.library === true,
      write: user?.write === true,
      files: user?.files === true,
      notes: user?.notes === true,
    },
    groups,
  };
}

/**
 * `GET /keys/current`. A key Zotero refuses is `rejected`; a rate limit is its
 * own kind, because a 429 is Zotero saying "not now" and telling a person their
 * key was not accepted over it sends them looking for a new key they do not
 * need. Anything else that is not a readable key document is `unavailable` or
 * `malformed`, and none of them stores anything. Zotero answers 401 for some
 * refusals and 403 for others; both mean the key was not accepted.
 *
 * The two failure kinds carry what happened — the upstream status, the retry
 * window, the thrown message — so the route can log a cause instead of a
 * sentence that reads the same for four unrelated faults. The key is never part
 * of any of it.
 */
async function validateKey(key: string): Promise<KeyLookup> {
  let response: Response;
  try {
    response = await fetch(`${ZOTERO_API}/keys/current`, {
      method: 'GET',
      headers: {
        'Zotero-API-Version': ZOTERO_API_VERSION,
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
    });
  } catch (error) {
    return { ok: false, kind: 'unavailable', status: null, cause: messageOf(error) };
  }
  if (response.status === 401 || response.status === 403) return { ok: false, kind: 'rejected' };
  if (response.status === 429) {
    return { ok: false, kind: 'rate_limited', retryAfter: response.headers.get('retry-after') };
  }
  if (!response.ok) {
    return { ok: false, kind: 'unavailable', status: response.status, cause: 'upstream refused it' };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    return { ok: false, kind: 'unavailable', status: response.status, cause: messageOf(error) };
  }
  const record = asRecord(body);
  const rawUserID = record?.userID;
  if (rawUserID === undefined || !/^\d+$/.test(String(rawUserID))) return { ok: false, kind: 'malformed' };

  return {
    ok: true,
    userID: String(rawUserID),
    username: typeof record?.username === 'string' ? record.username : '',
    permissions: permissionsFrom(record?.access),
  };
}

/** An error's own words for a log line, without ever carrying the key. */
function messageOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Say why a lookup failed, and say it once. Without this the four faults above
 * all reach the customer as one sentence and leave nothing behind: a 502 nobody
 * can explain after the fact is the failure this logs. The key is never in it.
 */
function logKeyFailure(where: string, lookup: Extract<KeyLookup, { ok: false }>): void {
  let detail: string;
  if (lookup.kind === 'rate_limited') {
    detail = `rate limited by Zotero, retry-after ${lookup.retryAfter ?? 'not sent'}`;
  } else if (lookup.kind === 'unavailable') {
    detail = `no usable answer from Zotero (status ${lookup.status ?? 'none'}): ${lookup.cause}`;
  } else {
    detail = lookup.kind;
  }
  console.error(`${where}: key lookup failed, ${detail}`);
}

/** Zotero's own retry window when it sent seconds, ours when it did not. */
function retryAfterSeconds(retryAfter: string | null): string {
  return retryAfter !== null && /^\d+$/.test(retryAfter) ? retryAfter : '60';
}

interface ZoteroGroup {
  id: string;
  name: string;
}

async function fetchGroups(key: string, userID: string): Promise<ZoteroGroup[] | null> {
  let response: Response;
  try {
    response = await fetch(`${ZOTERO_API}/users/${userID}/groups?limit=100`, {
      method: 'GET',
      headers: {
        'Zotero-API-Version': ZOTERO_API_VERSION,
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
    });
  } catch (error) {
    // Not silent: a group list that failed and a library with no groups look the
    // same to the page, and only a log line tells the two apart afterwards.
    console.error(`fetchGroups: no answer from Zotero: ${messageOf(error)}`);
    return null;
  }
  if (!response.ok) {
    console.error(`fetchGroups: Zotero answered ${response.status}`);
    return null;
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  if (!Array.isArray(body)) return null;

  const groups: ZoteroGroup[] = [];
  for (const row of body) {
    const record = asRecord(row);
    if (record === null) continue;
    if (typeof record.id !== 'string' && typeof record.id !== 'number') continue;
    const data = asRecord(record.data);
    groups.push({ id: String(record.id), name: typeof data?.name === 'string' ? data.name : '' });
  }
  return groups;
}

function librariesFrom(
  permissions: ZoteroPermissions,
  userID: string,
  username: string,
  groups: ZoteroGroup[],
): LibrarySummary[] {
  const libraries: LibrarySummary[] = [];
  if (permissions.user.library) {
    libraries.push({
      type: 'user',
      id: userID,
      name: username,
      permissions: { ...permissions.user },
    });
  }
  for (const group of groups) {
    const groupPermissions = permissions.groups[group.id] ?? permissions.groups.all;
    if (groupPermissions?.library !== true) continue;
    libraries.push({
      type: 'group',
      id: group.id,
      name: group.name,
      permissions: { library: true, write: groupPermissions.write },
    });
  }
  return libraries;
}

async function tenantForAccount(db: D1Database, accountId: number): Promise<Tenant | null> {
  const row = await db.prepare(TENANT_ID_BY_ACCOUNT).bind(accountId).first<{ id: string }>();
  if (row === null) return null;
  return new TenantsRepository(db).getTenant(row.id);
}

/** The suspension note, read by account so a session can only ever see its own tenant's. */
/**
 * The address Google gave us for this account, or null when it gave none. Read by
 * the session's own id: which account a page is showing is a fact the person needs
 * before the key matters, and "signed in as somebody else" is the mistake it
 * prevents.
 */
const SIGNED_IN_EMAIL = `
  SELECT email FROM accounts WHERE id = ?
`;

const SUSPENSION_BY_ACCOUNT = `
  SELECT status, suspended_at, suspended_reason FROM tenants
  WHERE id = (${TENANT_ID_BY_ACCOUNT})
`;

/**
 * What a suspended tenant reads when the operator left no note (issue #149).
 *
 * It used to say *reply to your invitation email*, and there is no email: the beta opened without one
 * (M7, #133–#138), so it sent a person to look for a message that was never sent. The address is the
 * landing page's first contact address, copied here because this Worker imports nothing from
 * `apps/landing`; `tests/suspension.test.ts` reads that file and fails if the two drift, or if this
 * sentence starts promising a message again.
 */
export const SUSPENDED_DEFAULT_REASON =
  "This account's access is paused. Write to operator.synaciel@gmail.com and we will look at it.";

/**
 * The id this account's tenant has, or will have: `ensureTenant` creates exactly
 * this row, and it is derived from the account rather than the address, so
 * changing an email never moves a tenant.
 */
function tenantIdForAccount(accountId: number): string {
  return `acct_${accountId}`;
}

async function ensureTenant(env: Env, accountId: number): Promise<Tenant> {
  const existing = await tenantForAccount(env.DB, accountId);
  if (existing !== null) return existing;

  const repository = new TenantsRepository(env.DB);
  try {
    return await repository.createTenant({ id: tenantIdForAccount(accountId), accountId });
  } catch (error) {
    const raced = await tenantForAccount(env.DB, accountId);
    if (raced !== null) return raced;
    throw error;
  }
}

/**
 * Replace the tenant's credential in one transaction. The table is one row per
 * tenant, and a reconnect must not lose the old key before the new one is
 * stored, so both statements go through D1's batch.
 */
async function replaceCredential(
  env: Env,
  tenantId: string,
  zoteroUserId: string,
  plaintext: string,
  permissions: ZoteroPermissions,
  masterKeys: MasterKeyring,
): Promise<void> {
  const keyVersion = Math.max(...Object.keys(masterKeys).map(Number));
  const encrypted = await encryptKey({ plaintext, tenantId, keyVersion, masterKeys });
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM zotero_credentials WHERE tenant_id = ?').bind(tenantId),
    env.DB.prepare(SQL.insertCredential).bind(
      tenantId,
      zoteroUserId,
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.keyVersion,
      now,
      now,
    ),
    env.DB.prepare(SQL.setCredentialPermissions).bind(JSON.stringify(permissions), tenantId),
  ]);
}

/**
 * Record one tenant-level action. The audit is a record of the operation, not a
 * condition of it: if the write fails the customer's request has already done
 * what it was asked, so the failure is logged and the primary operation stands.
 * It is logged rather than swallowed so a gap in the audit is visible, and it
 * never changes the response the customer gets. It answers the id of the row it wrote,
 * or `null` when the write failed: the mails are keyed on that id, so no row means no
 * event to key a mail on, and the caller sends nothing.
 */
async function audit(env: Env, tenantId: string, accountId: number, action: AuditAction): Promise<number | null> {
  try {
    return await new AuditRepository(env.DB).record({
      tenantId,
      actorKind: 'account',
      actorId: String(accountId),
      action,
      field: 'credential',
      at: Date.now(),
    });
  } catch (error) {
    console.error(`audit: could not record ${action}`, error);
    return null;
  }
}

/**
 * The address on the signed-in account: `accounts.email`, read by the account id the
 * session named, never anything the request body carried. A failed read or an account
 * without an address yields '' and the mailer refuses it as a bad recipient and logs
 * that, so neither can turn a stored key into an error response.
 */
async function accountEmail(env: Env, accountId: number): Promise<string> {
  try {
    const account = await env.DB.prepare(ACCOUNT_EMAIL).bind(accountId).first<{ email: string | null }>();
    return account?.email?.trim() ?? '';
  } catch (error) {
    console.error('connect: could not read the account email for a mail', error);
    return '';
  }
}

async function handleKey(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  const pending = await pendingDeletionRefusal(env, accountId);
  if (pending !== null) return pending;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Send a JSON object with a "key" field.' }, 400);
  }
  const submitted = asRecord(body)?.key;
  if (typeof submitted !== 'string') return json({ error: 'Send a JSON object with a "key" field.' }, 400);

  const key = submitted.trim();
  if (!KEY_SHAPE.test(key)) return json({ error: 'That does not look like a Zotero API key.' }, 400);

  const lookup = await validateKey(key);
  if (!lookup.ok) {
    if (lookup.kind === 'rejected') return json({ error: 'Zotero did not accept that key.' }, 422);
    logKeyFailure('POST /connect/key', lookup);
    if (lookup.kind === 'malformed') {
      return json({ error: 'Zotero returned an unreadable answer. Nothing was stored.' }, 502);
    }
    if (lookup.kind === 'rate_limited') {
      return json({ error: 'Zotero is busy right now. Nothing was stored; try again in a minute.' }, 503, {
        'retry-after': retryAfterSeconds(lookup.retryAfter),
      });
    }
    return json({ error: 'Zotero did not answer. Nothing was stored.' }, 502);
  }

  if (lookup.permissions.user.library !== true) {
    return json({ error: 'That key has no access to your personal library.' }, 422);
  }

  let masterKeys: MasterKeyring;
  try {
    masterKeys = parseKeyring(env.ZOTERO_KEYRING);
  } catch {
    return json({ error: 'Key storage is not configured.' }, 500);
  }

  // The row is created only for a key that passed every check: a rejected key
  // stores no tenant, exactly as before admission existed.
  const tenant = await ensureTenant(env, accountId);

  // Whether a credential row already exists decides the audit action, so it is read
  // before `replaceCredential` deletes the old row. `getCredential`, not
  // `getActiveCredential`: the gate revokes a credential at Zotero's 401/403 without
  // deleting it (`principal.ts`), so the row a person replaces when they paste a new
  // key after a leak is usually revoked — reading only active rows would record that
  // replacement as a first connection. It is not a comparison of keys: a re-paste of
  // the same key still replaces the row, so it is a rotation.
  const replacing = (await new TenantsRepository(env.DB).getCredential(tenant.id)) !== null;
  await replaceCredential(env, tenant.id, lookup.userID, key, lookup.permissions, masterKeys);
  const auditId = await audit(env, tenant.id, accountId, replacing ? 'credential_rotated' : 'connect');

  // Admitted here, not before the paste: an admission is a fact about a working
  // account, so a key Zotero rejects creates neither a tenant row nor a row in
  // `tenant_admissions`, and the two still appear together or not at all.
  await admitIfNeeded(env, tenant.id);

  // The mail for this event. Ordering, as found above: every refusal (session, body, key shape,
  // Zotero's answer, personal-library access, keyring) returned before `ensureTenant`;
  // `replaceCredential` has stored the key and `audit` has recorded the connection, so
  // this line is reached only on a path that actually stored a credential.
  //
  // Awaited inline, not `ctx.waitUntil` (handlers do not receive `ctx`): `sendMail`
  // never throws, so awaiting cannot fail the request, and awaiting keeps the log row
  // settled before the response. Worst case is the mailer's 10 s timeout on a slow
  // provider. The result is deliberately not read: a failed send was already logged by
  // the mailer and must never change what the customer is told.
  //
  // The key is the audit row's id, not a literal: `email_log` is unique on (tenant,
  // template, key), so one recorded event is one mail, and a second connect, with the
  // same key or another, is a second event and a second mail (issue #247). With no audit
  // row there is no event to key on, so nothing is sent.
  if (auditId !== null) {
    await sendMail(env.DB, env, {
      tenantId: tenant.id,
      to: await accountEmail(env, accountId),
      template: 'key-added',
      vars: { endpoint: env.MCP_RESOURCE },
      idempotencyKey: `key-added:${auditId}`,
    });
  }

  return json({
    connected: true,
    zoteroUserId: lookup.userID,
    permissions: summarizePermissions(lookup.permissions),
  });
}

async function handleState(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  // One read, before any branch: the suspended answer needs it as much as the
  // connected one, because a paused account still belongs to somebody. Never taken
  // from the request; only the session decides whose address this is.
  const signedIn = await env.DB.prepare(SIGNED_IN_EMAIL).bind(accountId).first<{ email: string | null }>();
  const account = { email: signedIn?.email ?? null };

  // Pending deletion is its own signed-in shape (issue #324): the dashboard shows the notice and the cancel button,
  // never the connected controls. Read before suspension and before any key reaches the keyring.
  const deletion = await new AccountDeletionRepository(env.DB).state(accountId);
  if (deletion !== null) {
    return json({
      account,
      connected: false,
      pendingDeletion: true,
      requestedAt: new Date(deletion.requestedAt).toISOString(),
      scheduledFor: new Date(deletion.scheduledFor).toISOString(),
      permissions: null,
      libraries: [],
    });
  }

  // The one route that names a suspension, and only to the session's own
  // account. It returns before the credential is read or decrypted: a suspended
  // tenant must not reach the keyring, and this route must not become a way to
  // test whether a stored key still works.
  const suspension = await env.DB.prepare(SUSPENSION_BY_ACCOUNT)
    .bind(accountId)
    .first<{ status: string; suspended_at: number | null; suspended_reason: string | null }>();
  if (suspension !== null && suspension.status === 'suspended') {
    const note = suspension.suspended_reason?.trim() ?? '';
    return json({
      account,
      connected: true,
      suspended: true,
      suspendedAt: suspension.suspended_at === null ? null : new Date(suspension.suspended_at).toISOString(),
      reason: note === '' ? SUSPENDED_DEFAULT_REASON : note,
      permissions: null,
      libraries: [],
    });
  }

  // No `admitted` claim: the beta is open, so there is no waiting state for the
  // page to render, and a field that is always true is a field that will lie
  // when the beta closes again.
  const tenant = await tenantForAccount(env.DB, accountId);
  if (tenant === null) return json({ account, connected: false, permissions: null, libraries: [] });

  const repository = new TenantsRepository(env.DB);
  const credential = await repository.getActiveCredential(tenant.id);
  if (credential === null) return json({ account, connected: false, permissions: null, libraries: [] });

  // The warning is read, not re-derived from Zotero: the grants were recorded
  // when the key was accepted, so a reload repeats the same alarm.
  const recorded = recordedPermissions(await repository.getCredentialPermissions(tenant.id));
  const storedSummary = recorded === null ? null : summarizePermissions(recorded);

  let masterKeys: MasterKeyring;
  try {
    masterKeys = parseKeyring(env.ZOTERO_KEYRING);
  } catch {
    return json({ error: 'Key storage is not configured.' }, 500);
  }

  const decrypted = await decryptKey({
    ciphertext: credential.ciphertext,
    iv: credential.iv,
    tenantId: tenant.id,
    keyVersion: credential.keyVersion,
    masterKeys,
  });
  if (!decrypted.ok) {
    return json({
      account,
      connected: true,
      zoteroUserId: credential.zoteroUserId,
      permissions: storedSummary,
      libraries: [],
      error: 'The stored key could not be opened. Reconnect it.',
    });
  }

  const lookup = await validateKey(decrypted.plaintext);
  if (!lookup.ok) {
    if (lookup.kind === 'rejected') {
      return json({
        account,
        connected: true,
        zoteroUserId: credential.zoteroUserId,
        permissions: storedSummary,
        libraries: [],
        error: 'Zotero did not accept the stored key. Reconnect it.',
      });
    }
    logKeyFailure('GET /connect/state', lookup);
    if (lookup.kind === 'rate_limited') {
      return json({ error: 'Zotero is busy right now. Try again in a minute.' }, 503, {
        'retry-after': retryAfterSeconds(lookup.retryAfter),
      });
    }
    return json({ error: 'Zotero did not answer. Try again.' }, 502);
  }

  const groups = await fetchGroups(decrypted.plaintext, lookup.userID);
  if (groups === null) return json({ error: 'Zotero did not answer. Try again.' }, 502);

  return json({
    account,
    connected: true,
    zoteroUserId: lookup.userID,
    permissions: storedSummary ?? summarizePermissions(lookup.permissions),
    libraries: librariesFrom(lookup.permissions, lookup.userID, lookup.username, groups),
  });
}

/**
 * `GET /connect/usage`: the signed-in person's daily allowance, what they have
 * spent today and when it resets, for the dashboard's meter.
 *
 * Authenticated exactly like `/connect/state`, and it charges nothing: reading
 * your own meter is not a tool call, so neither `consumeUsage` nor `consumeRate`
 * is reached from here. The clock is read once, so every field describes the
 * same instant. `used` is the pool — reads and renders charged against one cap,
 * the sum of `readCalls` and `renderUnits` — so at the instant a request is
 * refused `used` equals `limit` exactly. The two counters still come back apart
 * (`readCalls`, `pages`) because a page costs `USAGE_RENDER_WEIGHT` calls and the
 * difference is what the person can act on; `pagesRemaining` is what is left in
 * pages; the limit comes from `effectiveLimits`, never a literal, so a boosted
 * tenant sees the doubled cap.
 */
async function handleUsage(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  const pending = await pendingDeletionRefusal(env, accountId);
  if (pending !== null) return pending;

  const tenant = await tenantForAccount(env.DB, accountId);
  if (tenant === null) return json({ error: 'No Zotero key is connected, so there is no usage to show.' }, 404);

  const now = new Date();
  const limit = effectiveLimits(tenant.boostUntil, now).dailyCap;
  const { readCalls, renderUnits } = await usageToday(env.DB, tenant.id, now);
  const used = readCalls + renderUnits;
  const remaining = Math.max(0, limit - used);
  return json({
    limit,
    used,
    readCalls,
    pages: Math.floor(renderUnits / USAGE_RENDER_WEIGHT),
    remaining,
    pagesRemaining: Math.floor(remaining / USAGE_RENDER_WEIGHT),
    resetAt: usageReset(now).toISOString(),
    boostUntil: tenant.boostUntil,
  });
}

const PAYMENTS_DEFAULT_LIMIT = 25;
const PAYMENTS_MAX_LIMIT = 100;
const POSITIVE_INTEGER = /^[1-9][0-9]{0,15}$/;

/**
 * Statuses that bought their days. A `reversed` row was `paid` first, and PayPal taking the money back
 * does not shorten the boost, so it still bought its days; `pending` and `cancelled` never did. A code
 * row is `redeemed`, which bought `BOOST_DURATION_DAYS` on the code rail. Every figure is the constant
 * `recordBoost` extends by, never a literal here.
 */
function daysBought(status: string): number {
  return status === 'paid' || status === 'reversed' || status === 'redeemed' ? BOOST_DURATION_DAYS : 0;
}

/**
 * `GET /connect/payments?before=<instant>&limit=<n>`: the signed-in person's own donation history,
 * newest first, cursor-paged, with PayPal invoices and redeemed donation codes merged into one list.
 *
 * The tenant is the account's, resolved from `AUTH.validateConnectSession` and nothing else: a
 * `tenant` in the query string is not read. A suspended tenant reads its own history too, because
 * money is not a reason to hide the record. An account with no tenant, or a tenant with no rows, is
 * `200` with an empty list. Each row carries its rail: a PayPal row is invoice id, amount, currency,
 * status, `createdAt`, `paidAt` and the days it bought; a code row is amount, currency, `redeemed`,
 * `redeemedAt` and the days it bought, and never the code, its hash or its id. There is no payer,
 * funding source, address, fee or total. `limit` defaults to 25 and is capped at 100; `before` is the
 * exclusive statement instant (an invoice's `createdAt` or a code's `redeemedAt`), and `nextCursor` is
 * the last row read's instant as a string, or `null` when nothing older remains. Rows sharing one
 * instant are kept in one page, so the single sort key cannot skip or repeat a tie at the boundary.
 * Reading history charges nothing.
 */
async function handlePayments(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  const pending = await pendingDeletionRefusal(env, accountId);
  if (pending !== null) return pending;

  const query = new URL(request.url).searchParams;
  const beforeText = query.get('before');
  const limitText = query.get('limit');
  if (beforeText !== null && !POSITIVE_INTEGER.test(beforeText)) {
    return json({ error: 'before is the createdAt of the last payment you have, a whole number.' }, 400);
  }
  if (limitText !== null && !POSITIVE_INTEGER.test(limitText)) {
    return json({ error: `limit is a whole number from 1 to ${PAYMENTS_MAX_LIMIT}.` }, 400);
  }
  const before = beforeText === null ? null : Number(beforeText);
  const limit = limitText === null ? PAYMENTS_DEFAULT_LIMIT : Math.min(Number(limitText), PAYMENTS_MAX_LIMIT);

  // Whose statement this is, for the same reason the state route says it: a page of
  // somebody's money should name the somebody. Read by the session's own id only.
  const signedIn = await env.DB.prepare(SIGNED_IN_EMAIL).bind(accountId).first<{ email: string | null }>();
  const account = { email: signedIn?.email ?? null };

  const tenant = await env.DB.prepare(TENANT_ID_BY_ACCOUNT).bind(accountId).first<{ id: string }>();
  if (tenant === null) return json({ account, payments: [], nextCursor: null });

  const page = await new DonationStatementRepository(env.DB).listForTenant(tenant.id, before, limit);
  const last = page.rows.at(-1);
  // A reservation holds the place of an invoice PayPal has not named yet
  // (`POST /connect/donate`, #206): it is not something the person can pay or
  // receipt, so it is not history. Only the answer is filtered — the cursor is
  // still the last row read, or a page boundary could repeat or skip one.
  const payments = page.rows
    .filter((row) => row.rail !== 'PayPal' || !row.invoiceId.startsWith(DONATION_RESERVATION_PREFIX))
    .map((row) =>
      row.rail === 'code'
        ? {
            rail: 'code',
            amount: row.amount,
            currency: row.currency,
            status: row.status,
            redeemedAt: row.redeemedAt,
            days: daysBought(row.status),
          }
        : {
            rail: 'PayPal',
            invoiceId: row.invoiceId,
            amount: row.amount,
            currency: row.currency,
            status: row.status,
            createdAt: row.createdAt,
            paidAt: row.paidAt,
            days: daysBought(row.status),
          },
    );
  return json({
    account,
    payments,
    nextCursor:
      page.hasMore && last !== undefined ? String(last.rail === 'code' ? last.redeemedAt : last.createdAt) : null,
  });
}

const INVOICE_ID = /^[A-Za-z0-9-]{1,64}$/;

/** One of the tenant's own invoices. Both columns are bound: the invoice alone never selects a row. */
const INVOICE_FOR_TENANT = `
  SELECT invoice_id, amount, currency, status, created_at, paid_at FROM donation_invoices
  WHERE tenant_id = ? AND invoice_id = ?
`;

/**
 * `GET /connect/payments/{invoiceId}`: one of the signed-in person's own donations, for the receipt (issue #170).
 *
 * The tenant is the session's, as in the list. An invoice that belongs to another tenant, one that does not exist and
 * one whose id is not the shape PayPal issues are the same `404`, never `403`, so the route cannot be used to learn
 * which ids exist. `days` follows the list's rule (`daysBought`). There is no `boostUntil`: the boost end is the
 * tenant's, and after a second donation it is not a fact about this one. It answers every status the person's own row can have: whether a row earns a receipt is the
 * page's decision, because the status is the fact the page needs to explain a refusal. Reading charges nothing.
 */
async function handlePayment(request: Request, env: Env, invoiceId: string): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  const pending = await pendingDeletionRefusal(env, accountId);
  if (pending !== null) return pending;

  const notFound = () => json({ error: 'There is no payment with that id on this account.' }, 404);
  if (!INVOICE_ID.test(invoiceId)) return notFound();

  const tenant = await env.DB.prepare(TENANT_ID_BY_ACCOUNT).bind(accountId).first<{ id: string }>();
  if (tenant === null) return notFound();

  const row = await env.DB.prepare(INVOICE_FOR_TENANT).bind(tenant.id, invoiceId).first<{
    invoice_id: string;
    amount: string;
    currency: string;
    status: string;
    created_at: number;
    paid_at: number | null;
  }>();
  if (row === null) return notFound();
  return json({
    invoiceId: row.invoice_id,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    createdAt: row.created_at,
    paidAt: row.paid_at,
    days: daysBought(row.status),
  });
}

/**
 * Clear the shared session cookie. Its attributes must match the one
 * `apps/auth/src/session.ts` sets, including the production registrable domain,
 * or the browser keeps the old value. Clearing the cookie is not the same as
 * ending the session: the `connect_session:<id>` record lives in `OAUTH_KV`,
 * which only `apps/auth` writes, so the routes that mean to end it — sign-out
 * and disconnect — ask `AUTH.endConnectSession` first.
 */
function clearedSessionCookie(request: Request): string {
  const { hostname } = new URL(request.url);
  const domain = hostname === 'syn-forge.com' || hostname.endsWith('.syn-forge.com') ? '; Domain=syn-forge.com' : '';
  return `${CONNECT_SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0${domain}`;
}

/** The prefix every self-service token carries: recognisable to a secret scanner, and no colon, so never an OAuth token. */
const ACCESS_TOKEN_PREFIX = 'zmcp_';
const ACCESS_TOKEN_LABEL_MAX = 60;
const ACCESS_TOKEN_ID = /^[0-9a-f]{16}$/;

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** A label is the person's own name for a token: one to sixty characters, no control characters. */
function tokenLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const label = value.trim();
  if (label.length === 0 || label.length > ACCESS_TOKEN_LABEL_MAX) return null;
  for (const character of label) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return null;
  }
  return label;
}

/**
 * The access tokens of the signed-in person, and whether they can make one (a key is connected). Never the tokens
 * themselves: those were shown once, when they were made, and only their hashes are stored.
 */
async function handleTokenList(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  const pending = await pendingDeletionRefusal(env, accountId);
  if (pending !== null) return pending;

  const tenant = await tenantForAccount(env.DB, accountId);
  if (tenant === null) return json({ connected: false, tokens: [], limit: ACCESS_TOKEN_LIMIT });

  const repository = new TenantsRepository(env.DB);
  const connected = (await repository.getActiveCredential(tenant.id)) !== null;
  return json({ connected, tokens: await repository.listAccessTokens(tenant.id), limit: ACCESS_TOKEN_LIMIT });
}

/**
 * Make an access token and answer with it, once. The value is 256 random bits behind a fixed prefix; only its SHA-256
 * is stored, so nothing here can show it again, and it is never logged. It needs a connected key (a token with
 * nothing behind it is a dead end) and stops at `ACCESS_TOKEN_LIMIT` in the statement that stores it.
 */
async function handleTokenCreate(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  const pending = await pendingDeletionRefusal(env, accountId);
  if (pending !== null) return pending;

  const tenant = await tenantForAccount(env.DB, accountId);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Send a JSON object with a "label" field.' }, 400);
  }
  const label = tokenLabel(asRecord(body)?.label);
  if (label === null) {
    return json({ error: `Give the token a label of one to ${ACCESS_TOKEN_LABEL_MAX} characters.` }, 400);
  }

  const repository = new TenantsRepository(env.DB);
  if (tenant === null || (await repository.getActiveCredential(tenant.id)) === null) {
    return json({ error: 'Connect a Zotero key first.' }, 422);
  }

  const token = `${ACCESS_TOKEN_PREFIX}${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const created = await repository.createAccessToken({
    tenantId: tenant.id,
    tokenHash: await sha256Hex(token),
    id: hex(crypto.getRandomValues(new Uint8Array(8))),
    label,
  });
  if (created === null) {
    return json({ error: `You already have ${ACCESS_TOKEN_LIMIT} access tokens. Revoke one first.` }, 422);
  }

  // The mail for this event (issue #248), reached only once `createAccessToken` has stored the row. It is keyed on the
  // token's public id, so one stored token is one mail and a later token can never share the key. The label is the
  // stored row's, not the request body's; the token value is never passed: the template declares the label alone.
  // Awaited inline and unread, like the key mails: `sendMail` never throws and a failed send never changes the 201.
  await sendMail(env.DB, env, {
    tenantId: tenant.id,
    to: await accountEmail(env, accountId),
    template: 'token-created',
    vars: { label: created.label },
    idempotencyKey: `token-created:${created.id}`,
  });
  return json({ ...created, token }, 201);
}

/** Revoke one of the signed-in person's tokens. It stops working at once: the row is deleted. */
async function handleTokenRevoke(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  const pending = await pendingDeletionRefusal(env, accountId);
  if (pending !== null) return pending;

  const tenant = await tenantForAccount(env.DB, accountId);
  if (tenant === null) return json({ error: 'No such token.' }, 404);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Send a JSON object with an "id" field.' }, 400);
  }
  const id = asRecord(body)?.id;
  if (typeof id !== 'string' || !ACCESS_TOKEN_ID.test(id)) {
    return json({ error: 'Send a JSON object with an "id" field.' }, 400);
  }

  if (!(await new TenantsRepository(env.DB).revokeAccessToken(tenant.id, id))) {
    return json({ error: 'No such token.' }, 404);
  }

  // The mail for this event (issue #248), after the caller's own row is deleted. The 404 above returned first, so a
  // probe of someone else's token, or a repeat of a revoke, sends nothing. The key is the public id: the row is
  // gone but the id is the request's own, so a retry is the same key and can never meet another token's.
  await sendMail(env.DB, env, {
    tenantId: tenant.id,
    to: await accountEmail(env, accountId),
    template: 'token-revoked',
    vars: {},
    idempotencyKey: `token-revoked:${id}`,
  });
  return json({ revoked: true });
}

/**
 * How many unpaid invoices one tenant may hold at once (issue #206).
 *
 * Five: a person deciding what to give may leave a link or two open, and the
 * idempotency key already absorbs a double-click on one of them, so a handful
 * is intent. Past that the requests are a loop, and every miss costs a
 * PayPal token, a create, a send, a read and an email to the account's own
 * address. A place frees when its invoice is paid or lapses, so the count is the
 * tenant's outstanding intent, not a permanent allowance.
 */
export const DONATION_PENDING_LIMIT = 5;

/**
 * A place in the pending set, taken by one statement so two requests cannot both
 * take the last one: the row is inserted only while this tenant holds fewer than
 * `?7` pending invoices whose expiry is still ahead. `createAccessToken` reserves
 * its token's place the same way.
 *
 * The row carries the intent's idempotency key (`?8`), and the partial unique
 * index on `(tenant_id, idempotency_key)` is the mutex for one intent: when
 * another request already holds the key the insert does nothing
 * (`ON CONFLICT ... DO NOTHING`) instead of throwing, so a double-click is an
 * ordinary zero-row answer and not an error. Zero rows is therefore ambiguous
 * (the cap refused, or the key is taken) and the caller reads the key to tell
 * which (`reserveForIntent`). The conflict target repeats the index's `WHERE`
 * because SQLite only matches a partial index when it is spelled out.
 *
 * The id inserted here is a reservation, not an invoice: PayPal assigns the real
 * one, so the row is renamed once the send is confirmed (`DONATION_FINALIZE`).
 * The prefix carries a colon, which `INVOICE_ID` refuses, so the receipt route
 * cannot read a row that does not name an invoice yet.
 */
const DONATION_RESERVE = `
  INSERT INTO donation_invoices (invoice_id, tenant_id, amount, currency, created_at, expires_at, idempotency_key)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?8
  WHERE (
    SELECT COUNT(*) FROM donation_invoices
    WHERE tenant_id = ?2 AND status = 'pending' AND expires_at > ?5
  ) < ?7
  ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
  RETURNING invoice_id
`;

/**
 * The reserved row becomes the invoice's own row, in place. Renaming rather than
 * deleting and inserting is what keeps the pending count from dipping between
 * the two: a concurrent request could otherwise take the place this one holds.
 * The key stays on the row through the rename, so one intent stays one row.
 */
const DONATION_FINALIZE = `
  UPDATE donation_invoices SET invoice_id = ?1 WHERE invoice_id = ?2 AND status = 'pending'
`;

/** Gives back a place taken for an invoice that was never recorded. */
const DONATION_RELEASE = "DELETE FROM donation_invoices WHERE invoice_id = ? AND status = 'pending'";

/**
 * How many live pending places the tenant holds, and when the oldest lapses. A
 * refused tenant is told that wait, which is the soonest a place must free of
 * its own accord — paying one frees it sooner, and the sentence says so. The
 * count is what tells a cap refusal from a lost race when the insert is empty.
 */
const DONATION_NEXT_FREE = `
  SELECT COUNT(*) AS held, MIN(expires_at) AS next FROM donation_invoices
  WHERE tenant_id = ? AND status = 'pending' AND expires_at > ?
`;

export const DONATION_RESERVATION_PREFIX = 'reserve:';

/** A reservation id: the prefix and random hex, a shape PayPal never issues. */
function donationReservationId(): string {
  return `${DONATION_RESERVATION_PREFIX}${hex(crypto.getRandomValues(new Uint8Array(16)))}`;
}

/**
 * `POST /connect/donate`: turn one signed-in click into one PayPal invoice
 * naming the caller's own tenant, and answer the URL they pay at.
 *
 * The body is `{ "amount": "25.00", "idempotencyKey": "<uuid>" }` and nothing
 * else. Tenant and email come from the session — the tenant resolved by the
 * same lookup the tenant gate uses, the email from `accounts.email` — so a
 * request carrying either is ignored rather than honoured.
 *
 * The key names the intent (issue #165): the client mints one per press and
 * resends it on a retry or a double-click, and the row stores it, unique per
 * tenant. A key that already has a row is answered from that row, whatever its
 * status and whatever amount the retry carries (`answerIntent`); PayPal sees
 * one create, and the bucket and the pending set are charged nothing for that
 * resume. A new key always makes a new invoice, so a second deliberate
 * donation of the same amount is never suppressed. The key is never logged,
 * echoed or returned.
 *
 * A new invoice costs one charge from the tenant's own rate bucket and one place
 * in its pending set, both taken before PayPal is called: the charge paces the
 * route, and the place — at most `DONATION_PENDING_LIMIT` live at once — is what
 * stops the amount being cycled into an unbounded number of invoices and emails
 * (issue #206). A refusal is `429` with `Retry-After` and reaches neither PayPal
 * nor the tenant's address.
 *
 * This route grants nothing. The boost still comes only from
 * `POST /paypal/webhook`, which reads the `eisora-tenant:` reference off the
 * invoice that was actually paid.
 */
/** `429` with a `Retry-After`, the shape of every refusal on this route that is a wait. */
function donationWait(error: string, seconds: number): Response {
  const wait = json({ error }, 429);
  wait.headers.set('retry-after', String(seconds));
  return wait;
}

/**
 * The payer URL of an invoice this isolate read recently, so a retry of a pending intent does not read PayPal again
 * (issue #387). The URL of an invoice never changes, and the intent row, not PayPal, decides whether the answer is
 * still `pending`, so a cached URL is only ever served for a row already known to be pending. The window is short and
 * the map is bounded; a miss is one upstream read, exactly as before.
 */
const PAY_URL_CACHE_MS = 60_000;
const PAY_URL_CACHE_MAX = 200;
const payUrlCache = new Map<string, { payUrl: string; at: number }>();

function cachedPayUrl(invoiceId: string, now: number): string | null {
  const hit = payUrlCache.get(invoiceId);
  if (hit === undefined) return null;
  if (now - hit.at >= PAY_URL_CACHE_MS || now < hit.at) {
    payUrlCache.delete(invoiceId);
    return null;
  }
  return hit.payUrl;
}

function rememberPayUrl(invoiceId: string, payUrl: string, now: number): void {
  payUrlCache.delete(invoiceId);
  payUrlCache.set(invoiceId, { payUrl, at: now });
  while (payUrlCache.size > PAY_URL_CACHE_MAX) {
    const oldest = payUrlCache.keys().next().value;
    if (oldest === undefined) break;
    payUrlCache.delete(oldest);
  }
}

/**
 * The answer for an intent that already has a row: what the stored row says,
 * never what the request says. `amount` is the row's, so a retried intent that
 * carries another amount is still the same invoice.
 *
 * A pending invoice is handed back with its payer URL, read from PayPal. A paid
 * or reversed one has had its money move and a cancelled one is closed, so none
 * of them gets a URL: there is nothing left to pay. A `reserve:` row is an
 * invoice still being created, which PayPal does not know yet, so it is answered
 * with the wait; the same row left behind after it lapsed is a creation that
 * never finished, and it is not an invoice to name.
 *
 * A pending invoice past its expiry is neither payable nor closed yet, so it is closed here instead of
 * being left to the sweep (#243): the sweep runs when its cron fires, and until then this row is
 * `pending` with a payer URL PayPal has already lapsed, which is a link that takes no money. The
 * statement is the sweep's own — `status = 'pending' AND expires_at <= now` — so it can only close a row
 * that has really lapsed, and a row another request closed first is answered `cancelled` all the same.
 */
async function answerIntent(
  env: Env,
  row: DonationIntentRow,
  invoices: DonationInvoiceRepository,
  now: number,
): Promise<Response> {
  if (row.invoiceId.startsWith(DONATION_RESERVATION_PREFIX)) {
    if (row.status === 'pending') {
      return donationWait('This invoice is still being created. Try again in a moment.', 2);
    }
    return json({ error: 'That donation attempt did not finish. Start again.' }, 409);
  }
  if (row.status === 'pending' && row.expiresAt !== null && row.expiresAt <= now) {
    await invoices.markCancelled(row.invoiceId, now);
    return json({ invoiceId: row.invoiceId, amount: row.amount, status: 'cancelled', reused: true });
  }
  if (row.status !== 'pending') {
    return json({ invoiceId: row.invoiceId, amount: row.amount, status: row.status, reused: true });
  }
  const payUrl = cachedPayUrl(row.invoiceId, now) ?? recipientViewUrl(await readInvoice(env, row.invoiceId));
  if (payUrl === null) {
    console.error(`donate: PayPal returned no payer URL for ${row.invoiceId}`);
    return json({ error: 'paypal_unavailable' }, 502);
  }
  rememberPayUrl(row.invoiceId, payUrl, now);
  return json({ invoiceId: row.invoiceId, amount: row.amount, payUrl, status: 'pending', reused: true });
}

async function handleDonate(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  const pending = await pendingDeletionRefusal(env, accountId);
  if (pending !== null) return pending;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Send a JSON object with "amount" and "idempotencyKey" fields.' }, 400);
  }

  // Only `amount` and `idempotencyKey` are read. Anything else in the body — an
  // email, a tenant — has no path into the invoice.
  const amount = donationAmountAccepted(asRecord(body)?.amount);
  if (amount === null) {
    return json(
      {
        error: `Give an amount from ${DONATION_MIN_AMOUNT} to ${DONATION_MAX_AMOUNT} as a plain decimal with at most two fractional digits, for example 25.00.`,
      },
      422,
    );
  }
  // The refusal names the field and never repeats the value: a key is not echoed anywhere.
  const idempotencyKey = donationIdempotencyKeyAccepted(asRecord(body)?.idempotencyKey);
  if (idempotencyKey === null) {
    return json(
      {
        error:
          'Give an idempotencyKey as a lowercase UUID of 36 characters, as crypto.randomUUID() makes, for example 3f2b8c1e-9a4d-4e7b-8c21-5d6e7f809a1b.',
      },
      422,
    );
  }

  // Created only after the request is one this route will act on: an invalid
  // amount stores no tenant.
  const tenant = await ensureTenant(env, accountId);
  const account = await env.DB.prepare(ACCOUNT_EMAIL).bind(accountId).first<{ email: string | null }>();
  const email = account?.email?.trim();
  if (email === undefined || email === '') {
    return json({ error: 'Your account has no email address. Sign in again to refresh it.' }, 422);
  }

  const invoices = new DonationInvoiceRepository(env.DB);
  const now = Date.now();
  const clock = new Date(now);

  try {
    // Resume before create: an intent that already has a row is answered from
    // it. This read is the fast path for the common retry — it spares the rate
    // charge on a press that already has its invoice — and it is not what makes
    // the route idempotent: the reservation below is, because two requests can
    // both miss this read.
    const existing = await invoices.forIntent(tenant.id, idempotencyKey);
    if (existing !== null) return await answerIntent(env, existing, invoices, now);

    // One charge, for a new invoice only, before PayPal is called: this is the
    // only thing that paces four upstream calls and an email. It is the tenant's
    // own bucket — the one its MCP calls spend — so a boost widens it too.
    const limits = effectiveLimits(tenant.boostUntil, clock);
    const pace = await consumeRate(env.DB, tenant.id, 'read', clock, limits.rateBurst, limits.rateRefillPerSecond);
    if (!pace.allowed) {
      const paced = json({ error: 'Too many donation invoices just now. Try again shortly.' }, 429);
      paced.headers.set('retry-after', String(pace.retryAfterSeconds));
      return paced;
    }

    // The place is taken before PayPal is called, so a tenant already holding
    // the limit mints no further invoice (and sends no further email) even under
    // a burst: the count and the insert are one statement, as an access token's
    // place is.
    const reserved = donationReservationId();
    const reserve = () =>
      env.DB.prepare(DONATION_RESERVE)
        .bind(
          reserved,
          tenant.id,
          amount,
          DONATION_CURRENCY,
          now,
          now + DONATION_INVOICE_TTL_MS,
          DONATION_PENDING_LIMIT,
          idempotencyKey,
        )
        .first<{ invoice_id: string }>();
    // The cap refusal: how many places are held, and the wait until the oldest lapses.
    const held = async () =>
      (await env.DB.prepare(DONATION_NEXT_FREE)
        .bind(tenant.id, now)
        .first<{ held: number; next: number | null }>()) ?? {
        held: 0,
        next: null,
      };
    const capped = (next: number | null) =>
      donationWait(
        `You already have ${DONATION_PENDING_LIMIT} unpaid donation invoices. Pay one, or wait for it to expire, before starting another.`,
        Math.max(1, Math.ceil(((next ?? now + DONATION_INVOICE_TTL_MS) - now) / 1000)),
      );

    let placed = await reserve();
    if (placed === null) {
      // An empty insert is ambiguous: the cap refused it, or another request
      // holding this key won the race. One read of the key tells which.
      const winner = await invoices.forIntent(tenant.id, idempotencyKey);
      if (winner !== null) return await answerIntent(env, winner, invoices, now);

      // No row for the key: the cap refused, unless the winner released its place
      // between our insert and our read. Tell them apart by the count.
      const places = await held();
      if (places.held >= DONATION_PENDING_LIMIT) return capped(places.next);

      // The place is free and the key is free: try once more, never in a loop.
      placed = await reserve();
      if (placed === null) {
        const latest = await invoices.forIntent(tenant.id, idempotencyKey);
        if (latest !== null) return await answerIntent(env, latest, invoices, now);
        const again = await held();
        if (again.held >= DONATION_PENDING_LIMIT) return capped(again.next);
        // Neither a row nor a full set explains the refusal. Inventing an invoice is worse than saying so.
        console.error('donate: the reservation was refused and nothing explains it');
        const unavailable = json({ error: 'Could not start this donation. Try again shortly.' }, 503);
        unavailable.headers.set('retry-after', '2');
        return unavailable;
      }
    }

    let recorded = false;
    try {
      const token = await accessToken(env);
      const invoiceNumber = `EISORA-${now.toString(36)}-${hex(crypto.getRandomValues(new Uint8Array(4)))}`;
      const invoice = { tenantId: tenant.id, amount, email, invoiceNumber };
      let invoiceId: string;
      try {
        invoiceId = await createInvoice(
          env,
          donationInvoice({ ...invoice, expiresAt: now + DONATION_INVOICE_TTL_MS }),
          token,
        );
      } catch (error) {
        // The due date is a courtesy to the payer, and our own expiry still closes the invoice, so a refusal of
        // it must not stop a donation: log it and create the invoice without the date.
        if (!(error instanceof PayPalError) || (error.status !== 400 && error.status !== 422)) throw error;
        console.error(
          'donate: PayPal refused the due date, creating the invoice without it',
          error.status,
          error.debugId,
        );
        invoiceId = await createInvoice(env, donationInvoice(invoice), token);
      }
      await sendInvoice(env, invoiceId, token);

      // The invoice is sent before its row names it: a crash between the two
      // leaves an invoice the payer received and a row that is still only a
      // reservation, never a row PayPal never made. The reservation is renamed
      // rather than replaced, so the pending count does not dip in between.
      try {
        const renamed = await env.DB.prepare(DONATION_FINALIZE).bind(invoiceId, reserved).run();
        recorded = (renamed.meta.changes ?? 0) > 0;
        if (!recorded) console.error(`donate: the place reserved for ${invoiceId} was gone when the invoice was sent`);
      } catch (failure) {
        // The payer's invoice exists and works; failing the answer would only
        // invite a retry that mails a second one.
        console.error('donate: could not record the sent invoice', failure);
      }

      const payUrl = recipientViewUrl(await readInvoice(env, invoiceId, token));
      if (payUrl === null) {
        console.error(`donate: PayPal returned no payer URL for ${invoiceId}`);
        return json({ error: 'paypal_unavailable' }, 502);
      }
      rememberPayUrl(invoiceId, payUrl, now);
      return json({ invoiceId, amount, payUrl, status: 'pending', reused: false });
    } catch (error) {
      // A row that never became the invoice's own row gives its place back, so a
      // failed attempt does not hold a slot for the whole invoice lifetime. A
      // recorded one keeps it: the payer's invoice exists.
      if (!recorded) {
        try {
          await env.DB.prepare(DONATION_RELEASE).bind(reserved).run();
        } catch (failure) {
          console.error('donate: could not give back the reserved place', failure);
        }
      }
      if (!(error instanceof PayPalError)) throw error;
      console.error('donate: paypal unavailable', error.status, error.debugId);
      return json({ error: 'paypal_unavailable' }, 502);
    }
  } catch (error) {
    if (!(error instanceof PayPalError)) throw error;
    console.error('donate: paypal unavailable', error.status, error.debugId);
    return json({ error: 'paypal_unavailable' }, 502);
  }
}

/**
 * The one sentence every refusal of a code answers with: a malformed code, one nobody issued and one
 * already spent. They are the same `422` on purpose, so the route is not an oracle for which codes exist
 * or have been used, and the code a person typed is never repeated back.
 */
const DONATION_CODE_REFUSED = 'That code is not valid, has already been used or was typed wrong.';

/**
 * `POST /connect/donate/redeem`: spend one donation code for the signed-in account's own tenant (#154).
 *
 * The body is `{ "code": "XXXX-XXXX-..." }` and only `code` is read. The tenant comes from the session,
 * never the body, so a code cannot be pointed at another tenant. The code is canonicalised and hashed;
 * the plaintext is not stored, logged, audited or echoed. What it is worth is the amount on its row.
 *
 * The spend, the boost and the one `donation_received` audit row are one batch
 * (`DonationCodeRepository.redeem`), so a code is spent exactly once however many requests race for it.
 * Like `POST /connect/donate`, a suspended tenant is not refused here: it is the person's own money
 * arriving, and a suspension is lifted by the operator, not by withholding what they paid for.
 */
async function handleDonateRedeem(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  const pending = await pendingDeletionRefusal(env, accountId);
  if (pending !== null) return pending;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Send a JSON object with a "code" field.' }, 400);
  }

  // Only `code` is read. A malformed code is the same refusal as an unknown or spent one, before any
  // tenant is created or any row is read.
  const codeHash = await hashDonationCodeInput(asRecord(body)?.code);
  if (codeHash === null) return json({ error: DONATION_CODE_REFUSED }, 422);

  const tenant = await ensureTenant(env, accountId);
  const redeemed = await new DonationCodeRepository(env.DB).redeem(codeHash, tenant.id, accountId, Date.now());
  if (redeemed === null) return json({ error: DONATION_CODE_REFUSED }, 422);
  return json({ amount: redeemed.amount, boostUntil: redeemed.boostUntil });
}

async function handleDisconnect(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);
  const pending = await pendingDeletionRefusal(env, accountId);
  if (pending !== null) return pending;

  const tenant = await tenantForAccount(env.DB, accountId);
  if (tenant !== null) {
    // Copies first: if the bucket refuses, the credential survives so the
    // customer still has a working account and can retry, rather than losing
    // the pointer to objects that were never deleted.
    try {
      await deleteTenantCopies(env, tenantNamespace(tenant.id));
    } catch (error) {
      console.error('disconnect: could not delete stored copies', error);
      return json({ error: 'Could not delete the stored copies. Nothing was disconnected; try again.' }, 502);
    }
    // The tokens go before the credential: a token with no key behind it is useless, but a token that outlived
    // a disconnect would still be a live bearer for the next key this person connects. If this fails, nothing else
    // has been deleted yet and the customer can retry.
    await new TenantsRepository(env.DB).deleteAccessTokens(tenant.id);
    await new FileLinksRepository(env.DB).deleteForTenant(tenant.id);
    // The delete itself says whether this request removed a key, so the audit row and the mail below belong to the
    // request whose delete won. Reading the credential first let two concurrent disconnects both see one (issue #381).
    const removed = await env.DB.prepare('DELETE FROM zotero_credentials WHERE tenant_id = ? RETURNING tenant_id')
      .bind(tenant.id)
      .first<{ tenant_id: string }>();
    const hadCredential = removed !== null;
    const auditId = hadCredential ? await audit(env, tenant.id, accountId, 'disconnect') : null;

    // The mail for this event, keyed on its audit row like `key-added` (issue #247). The address
    // comes from `accounts`, which this handler never touches, so reading it after the deletes
    // is the same read as before them. Awaited inline and unread, as in `handleKey`.
    if (hadCredential && auditId !== null) {
      await sendMail(env.DB, env, {
        tenantId: tenant.id,
        to: await accountEmail(env, accountId),
        template: 'key-removed',
        vars: {},
        idempotencyKey: `key-removed:${auditId}`,
      });
    }
  }

  // The key and the copies are gone, so the disconnect has happened. Ending the
  // session is the one step left, and it cannot undo the rest: if `AUTH` refuses,
  // the record is left to expire on its own and the answer is still `200`, rather
  // than an error the customer would retry for a disconnect already done.
  const id = sessionId(request);
  if (id !== null) {
    try {
      await (env.AUTH as unknown as ConnectAuthBinding).endConnectSession(id);
    } catch (error) {
      console.error('disconnect: could not end the session', error);
    }
  }

  const response = json({ connected: false });
  response.headers.set('set-cookie', clearedSessionCookie(request));
  return response;
}

/**
 * `POST /connect/account/deletion` requests the 7-day deletion (issue #324); `DELETE` cancels it.
 *
 * The request writes the pending instants first, so a retry after a partial revocation finds the same schedule and
 * can finish the job. It then revokes every OAuth grant and ends every Connect session through `AUTH` and deletes
 * every `tenant_tokens` row for the account's tenants; the Zotero key, tenant, usage and payment rows are left until
 * the cron purge is due. The cookie is cleared because the session it carried was just ended.
 *
 * Cancel clears both columns and the pending KV marker. Old sessions, grants and tokens stay dead; the signed-in
 * pending session stays usable and the dashboard can reload the normal state.
 */
async function handleAccountDeletion(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST' && request.method !== 'DELETE') return methodNotAllowed('POST, DELETE');

  const accountId = await connectedAccount(request, env);
  if (accountId === null) return json({ error: 'Sign in to continue.' }, 401);

  const repository = new AccountDeletionRepository(env.DB);
  if (request.method === 'POST') {
    let state: { requestedAt: number; scheduledFor: number };
    try {
      state = await repository.request(accountId, Date.now());
    } catch (error) {
      console.error('account deletion: could not record the request', error);
      return json({ error: 'Could not schedule the deletion. Try again.' }, 500);
    }

    try {
      await revokeConnectedAccess(env, accountId);
      await repository.deleteTenantTokens(accountId);
    } catch (error) {
      console.error('account deletion: the request is recorded but revocation did not finish', error);
      return json(
        {
          error: 'The deletion is scheduled, but access could not be fully revoked just now. Sign in again and retry.',
        },
        502,
      );
    }

    // The farewell goes out only once the request is recorded and access is revoked: the letter
    // reports that state, and a 502 above must not claim it. `sendMail` never throws and its result
    // is unread, like the key and token mails. The key is the request instant, so a repeat POST and
    // a concurrent retry answer `duplicate` with no fetch while a later 7-day request is a new event.
    await sendMail(env.DB, env, {
      tenantId: `account:${accountId}`,
      to: await accountEmail(env, accountId),
      template: 'farewell',
      vars: { deletedOn: longDate(utcDate(state.scheduledFor)) },
      idempotencyKey: `farewell:${state.requestedAt}`,
    });

    const response = json({
      pendingDeletion: true,
      requestedAt: new Date(state.requestedAt).toISOString(),
      scheduledFor: new Date(state.scheduledFor).toISOString(),
    });
    response.headers.set('set-cookie', clearedSessionCookie(request));
    return response;
  }

  // A purge that has claimed the account is past the point of cancelling: answer 409 and clear nothing.
  if (!(await repository.cancel(accountId))) {
    return json({ error: 'The account is being deleted now and can no longer be restored.' }, 409);
  }
  try {
    await (env.AUTH as unknown as ConnectAuthBinding).clearAccountPending(accountId);
  } catch (error) {
    console.error('account deletion: could not clear the pending marker on cancel', error);
  }
  return json({ pendingDeletion: false });
}

/**
 * Sign out: end the session on the authorization Worker, then clear the cookie. It is idempotent, so a request with no
 * cookie, or one whose session is already gone, is the same `200` and asks `AUTH` nothing it need not. The key stays
 * stored; leaving is not disconnecting. If the session could not be ended the cookie is kept, and the answer says so:
 * a sign-out that clears the cookie but leaves the record alive has not signed anyone out.
 */
async function handleSignOut(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');

  const id = sessionId(request);
  if (id !== null) {
    try {
      await (env.AUTH as unknown as ConnectAuthBinding).endConnectSession(id);
    } catch (error) {
      console.error('signout: could not end the session', error);
      return json({ error: 'Could not sign you out. You are still signed in; try again.' }, 502);
    }
  }

  const response = json({ signedOut: true });
  response.headers.set('set-cookie', clearedSessionCookie(request));
  return response;
}

/**
 * `/connect/payments/<id>`: matched by `route()`'s default branch, and the one
 * path that is a route without being a key of `ROUTE_METHODS`. One pattern for
 * both, so a dispatch and its preflight cannot disagree.
 */
const RECEIPT_PATH = /^\/connect\/payments\/([^/]+)$/;

const ROUTE_METHODS: Readonly<Record<string, string>> = {
  '/connect/key': 'POST',
  '/connect/state': 'GET',
  '/connect/usage': 'GET',
  '/connect/disconnect': 'POST',
  '/connect/signout': 'POST',
  '/connect/account/deletion': 'POST, DELETE',
  '/connect/tokens': 'GET',
  '/connect/tokens/create': 'POST',
  '/connect/tokens/revoke': 'POST',
  '/connect/donate': 'POST',
  '/connect/donate/redeem': 'POST',
  '/connect/payments': 'GET',
};

async function route(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  switch (pathname) {
    case '/connect/key':
      return handleKey(request, env);
    case '/connect/state':
      return handleState(request, env);
    case '/connect/usage':
      return handleUsage(request, env);
    case '/connect/disconnect':
      return handleDisconnect(request, env);
    case '/connect/signout':
      return handleSignOut(request, env);
    case '/connect/account/deletion':
      return handleAccountDeletion(request, env);
    case '/connect/tokens':
      return handleTokenList(request, env);
    case '/connect/tokens/create':
      return handleTokenCreate(request, env);
    case '/connect/tokens/revoke':
      return handleTokenRevoke(request, env);
    case '/connect/donate':
      return handleDonate(request, env);
    case '/connect/donate/redeem':
      return handleDonateRedeem(request, env);
    case '/connect/payments':
      return handlePayments(request, env);
    default: {
      const receipt = RECEIPT_PATH.exec(pathname);
      if (receipt !== null) {
        let invoiceId = '';
        try {
          invoiceId = decodeURIComponent(receipt[1] ?? '');
        } catch {
          // A malformed escape is an id nothing issued: the same 404 as any other.
        }
        return handlePayment(request, env, invoiceId);
      }
      return textResponse(404, 'Not found');
    }
  }
}

/**
 * Every Connect route that belongs to this Worker. The caller checks the prefix.
 *
 * These routes are credentialed (the session cookie) and state-changing, and the
 * dashboard calls them from its own origin, so the origin policy lives here and
 * is deliberately narrow:
 *
 * - The dashboard origin is answered with CORS: its own `Origin` echoed back,
 *   `Access-Control-Allow-Credentials: true`, `Vary: Origin`, and a preflight.
 *   It is never `*`: a wildcard cannot be combined with credentials, and
 *   answering any origin would let any site the signed-in person visits read
 *   their libraries or delete their key.
 * - Any other `Origin` is `403`, with no CORS headers. For a state-changing
 *   `POST` that refusal is also the CSRF defence: a cross-site form or a
 *   `fetch` from a page we did not list is stopped before the session is read.
 * - No `Origin` (a same-origin request, or a caller that is not a browser) is
 *   answered as before.
 *
 * The `/mcp` resource path never reaches this module and these routes never
 * reach the resource server: `index.ts` dispatches `/connect` ahead of both, and
 * `oauthHandler` serves nothing but `/mcp`. A bearer token is not accepted
 * here and a session cookie is not accepted there.
 */
export async function handleConnect(request: Request, env: Env): Promise<Response> {
  const issuer = env.AUTH_ISSUER;
  const origin = request.headers.get('origin');
  const dashboard = allowedDashboardOrigin(origin, issuer);

  if (origin !== null && dashboard === null && origin !== new URL(request.url).origin) {
    return withDashboardCors(
      request,
      new Response(JSON.stringify({ error: 'Forbidden origin' }), {
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      }),
      issuer,
    );
  }

  // The receipt route is a pattern rather than a key of `ROUTE_METHODS`, so it is
  // answered here by name: without that, its preflight skipped `dashboardPreflight`
  // and landed in `handlePayment`, which answered `405` (issue #209).
  const pathname = new URL(request.url).pathname;
  const method = ROUTE_METHODS[pathname] ?? (RECEIPT_PATH.test(pathname) ? 'GET' : undefined);
  if (method !== undefined) {
    const preflight = dashboardPreflight(request, issuer, `${method}, OPTIONS`);
    if (preflight !== null) return preflight;
  }

  try {
    return withDashboardCors(request, await route(request, env), issuer);
  } catch (error) {
    if (!(error instanceof SessionCheckUnavailable)) throw error;
    const retry = json({ error: 'Your session could not be checked just now. Try again in a few seconds.' }, 503);
    retry.headers.set('retry-after', '5');
    return withDashboardCors(request, retry, issuer);
  }
}
