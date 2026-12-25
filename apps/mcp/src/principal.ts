/**
 * The request gate for a tenant deployment.
 *
 * With `TENANCY_MODE=on`, a request is authenticated to a tenant principal and
 * that principal's encrypted Zotero key is opened for this request only. Every
 * refusal happens here, before `handleMcpPost` dispatches anything and before
 * any request leaves for Zotero: a suspended tenant, a credential that is
 * missing, revoked or does not decrypt, and a write from a tenant that is
 * read-only or has not opted in.
 *
 * Refusal shapes are deliberate. Every identity failure — no token, an unknown
 * token, the deployment token, a suspended tenant, a token whose tenant row is
 * gone — returns the identical 401 byte for byte, because "this tenant exists
 * but is suspended" is itself information. A tenant that authenticated but has
 * no usable key gets one 403 whose text is the same for absent, revoked and
 * undecryptable rows. Only the caller's own policy refusal (read-only, no write
 * opt-in) names its reason, and that reveals nothing about another tenant.
 *
 * Beta admission is no longer a refusal. It used to be `403 not_admitted` for a
 * tenant the operator had not admitted; the beta is open, so a tenant seen for
 * the first time is recorded in `tenant_admissions` and the request continues.
 * Nothing in this file turns a tenant away for not being on a list.
 *
 * The interim principal is an opaque bearer token stored as SHA-256 in
 * `tenant_tokens`; M2 replaces `authorizeTenantRequest` with a JWT `iss`/`sub`
 * to account mapping and keeps the refusals as they are.
 */

import { insufficientScope, type OAuthResourceAuth } from '@cloudflare/workers-oauth-provider';
import {
  ACCESS_TOKEN_USED_STEP_MS,
  AdmissionRepository,
  consumeRate,
  consumeUsage,
  decryptKey,
  effectiveLimits,
  type MasterKeyring,
  OPEN_BETA_ADMITTED_BY,
  type RateRefused,
  type Tenant,
  TenantsRepository,
  type UsageKind,
  type UsageRefused,
} from '@zmcp/core';
import {
  changesZotero,
  findTool,
  MAX_BATCH,
  RENDER_TOOL_NAME,
  resolveWriteConcurrency,
  tenantReach,
  toolReadUnits,
  type ZoteroAccess,
  ZoteroError,
} from '@zmcp/mcp-core';
import { acquireRender, concurrencyRefused, type RenderLease, releaseRender, renewRender } from './rendergate';
import { acquireHostSlot, type HostLease, releaseHostSlot, renewHostSlot } from './renderqueue';

export type TenancyMode = 'off' | 'on';

const BEARER_PREFIX = /^bearer\s+/i;

/** One body for every identity refusal, so none of them is an oracle. */
const UNAUTHORIZED_BODY = { error: 'Unauthorized: send a valid bearer token' };

const NO_KEY = 'No Zotero key is linked to this account.';
const READ_ONLY_WRITE = 'Write refused: this account is read-only. Reads still work.';
const NO_WRITE_OPT_IN = 'Write refused: writes are not enabled for this account.';
const UPSTREAM_DOWN = 'Zotero is unavailable; nothing was performed.';

/** The two scopes `apps/auth` issues for this resource. */
const READ_SCOPE = 'zotero.read';
const WRITE_SCOPE = 'zotero.write';

/** The application data the authorization server stored with the grant. */
export interface OAuthProps {
  accountId?: number;
  email?: string;
  authIssuer?: string;
}

/**
 * The issuer mints opaque access tokens as `<userId>:<grantId>:<secret>`: the
 * numeric account id, the grant id and a random suffix. The shape is the only
 * way to tell an OAuth bearer from a tenant token before either is validated,
 * because both arrive as `Authorization: Bearer`. A string outside this shape
 * takes the tenant-token path unchanged and never asks the authorization
 * server; a string inside it is validated over the Service Binding and is
 * never compared against `tenant_tokens`.
 */
export function isOAuthToken(token: string): boolean {
  return /^[1-9]\d*:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(token);
}

/**
 * An account owns one tenant today. `@zmcp/core` has no by-account accessor,
 * and this slice may not add one, so the lookup's only statement lives here
 * and the row is read back through `TenantsRepository` so the status and
 * opt-in mapping stay in one place. Multiple rows are ordered deterministically
 * rather than guessed; the dashboard that can create a second tenant must make
 * this choice explicit.
 */
const TENANT_ID_BY_ACCOUNT = `
  SELECT id FROM tenants WHERE account_id = ? ORDER BY created_at ASC, id ASC LIMIT 1
`;

async function tenantForAccount(db: D1Database, accountId: number): Promise<Tenant | null> {
  const row = await db.prepare(TENANT_ID_BY_ACCOUNT).bind(accountId).first<{ id: string }>();
  if (row === null) return null;
  return new TenantsRepository(db).getTenant(row.id);
}

/** `TENANCY_MODE` unset or `off` keeps the single-tenant deployment; anything else is a refusal. */
export function tenancyMode(env: Env): TenancyMode {
  const raw = String(env.TENANCY_MODE ?? '')
    .trim()
    .toLowerCase();
  if (raw === '' || raw === 'off') return 'off';
  if (raw === 'on') return 'on';
  throw new Error(`TENANCY_MODE must be "on" or "off" (got "${raw}")`);
}

export function presentedToken(request: Request): string | null {
  const authorization = request.headers.get('authorization');
  if (authorization && BEARER_PREFIX.test(authorization)) {
    return authorization.replace(BEARER_PREFIX, '').trim();
  }
  const apiKey = request.headers.get('x-api-key');
  if (apiKey) return apiKey.trim();
  const authToken = request.headers.get('x-auth-token');
  if (authToken) return authToken.trim();
  return null;
}

async function digest(value: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(value);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/** Constant-time comparison: comparing digests avoids leaking length and prefix. */
export async function tokensMatch(presented: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(presented), digest(expected)]);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

/** The single-tenant deployment's shared token, and nothing else in tenant mode. */
export async function authorized(request: Request, env: Env): Promise<boolean> {
  if (!env.MCP_AUTH_TOKEN) return false;
  const token = presentedToken(request);
  if (token === null || token === '') return false;
  return tokensMatch(token, env.MCP_AUTH_TOKEN);
}

/**
 * Record that a tenant is in the beta, the first time it is seen.
 *
 * The beta is open (Yashindo, 2026-12-21), so this admits instead of refusing:
 * there is no state in which a signed-in person holding a valid key is turned
 * away. `ON CONFLICT DO NOTHING` keeps the first row exactly as written, so an
 * admission an operator recorded by hand is never relabelled by a later
 * sighting.
 *
 * A failure here is logged and the request continues. Admission is now
 * bookkeeping, and a D1 hiccup must not lock a customer out of something they
 * are paying for; the next request writes the row.
 */
export async function admitIfNeeded(env: Env, tenantId: string): Promise<void> {
  try {
    const repository = new AdmissionRepository(env.DB);
    if (await repository.isAdmitted(tenantId)) return;
    await repository.admit({
      tenantId,
      at: Date.now(),
      by: OPEN_BETA_ADMITTED_BY,
      note: 'first seen while the beta was open',
    });
  } catch (error) {
    console.error('admission: could not record', error);
  }
}

export function unauthorized(): Response {
  return new Response(JSON.stringify(UNAUTHORIZED_BODY), {
    status: 401,
    headers: { 'WWW-Authenticate': 'Bearer realm="zotero-mcp"', 'Content-Type': 'application/json' },
  });
}

function refused(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * The pacing refusal, next to the cap's so the two cannot drift apart in shape.
 *
 * Both are `429` because the client's move is the same — wait `Retry-After` and
 * retry — but the `code` tells them apart and the message says which one it is:
 * this lifts on its own within seconds, the cap rolls at the day boundary.
 * Neither reaches Zotero or the renderer.
 */
function rateRefused(decision: RateRefused): Response {
  // A request heavier than the whole bucket never fits, however long the client waits, so "retry" would be a lie:
  // say to split it, and keep the same shape and code so a client reads one refusal.
  const message =
    decision.weight > decision.burst
      ? `This request needs ${decision.weight} read-equivalents of ${decision.kind} work and the whole burst limit is ` +
        `${decision.burst}, so it can never fit in one request. Split it into smaller requests (batched calls are charged ` +
        'per key); this is a burst limit, not the daily cap.'
      : `Too many requests for ${decision.kind} work: ${decision.weight} read-equivalents are needed and ` +
        `about ${decision.tokens.toFixed(1)} are available. This is a burst limit that clears on its own, ` +
        `not the daily cap; retry after ${decision.retryAfterSeconds} seconds.`;
  return new Response(
    JSON.stringify({
      error: message,
      code: 'rate_limit',
      retryAfterSeconds: decision.retryAfterSeconds,
    }),
    {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': String(decision.retryAfterSeconds) },
    },
  );
}

/**
 * The cap refusal extends the policy shape rather than inventing a second one:
 * `error` is the sentence a client displays, `resetAt` is the same instant
 * machine-readably, and `Retry-After` carries it in whole seconds. The `code`
 * keeps it distinct from the render concurrency refusal, which lifts in
 * seconds rather than at the next day boundary.
 */
function capRefused(decision: UsageRefused): Response {
  return new Response(
    JSON.stringify({
      error: `Daily usage cap reached for ${decision.kind} work; it resets at ${decision.resetAt}.`,
      code: 'daily_cap',
      resetAt: decision.resetAt,
    }),
    {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': String(decision.retryAfterSeconds) },
    },
  );
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/** Fixed-length hash compare; an unknown hash never reaches it, but keep it constant-time anyway. */
function hashesMatch(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * `ZOTERO_KEYRING` is a JSON object mapping key version to a base64-encoded
 * 32-byte AES-256 secret, e.g. `{"1":"<base64>"}`. A version that is absent,
 * malformed or the wrong size is a misconfiguration, not a caller's error: the
 * gate refuses with 500 rather than guessing a key.
 */
export function parseKeyring(value: string | undefined): MasterKeyring {
  const raw = String(value ?? '').trim();
  if (raw === '') throw new Error('ZOTERO_KEYRING is not set');

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('ZOTERO_KEYRING is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('ZOTERO_KEYRING must be a JSON object of version -> base64 secret');
  }

  const keyring: Record<number, Uint8Array> = {};
  for (const [version, secret] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[1-9]\d*$/.test(version)) throw new Error(`ZOTERO_KEYRING has an invalid version "${version}"`);
    if (typeof secret !== 'string') throw new Error(`ZOTERO_KEYRING version ${version} is not a string`);
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64(secret);
    } catch {
      throw new Error(`ZOTERO_KEYRING version ${version} is not base64`);
    }
    if (bytes.byteLength !== 32) throw new Error(`ZOTERO_KEYRING version ${version} must decode to 32 bytes`);
    keyring[Number(version)] = bytes;
  }
  if (Object.keys(keyring).length === 0) throw new Error('ZOTERO_KEYRING is empty');
  return keyring;
}

/** One `tools/call` as the request names it: the tool and the arguments the tool will be handed. */
interface RequestedCall {
  name: string;
  args: Record<string, unknown>;
}

/** The tool calls one request asks to run, or `[]` when the body is absent or unparseable. */
async function requestedToolCalls(request: Request): Promise<RequestedCall[]> {
  if (request.method !== 'POST') return [];

  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    // A malformed body is `handleMcpPost`'s 400, not a gate decision: nothing
    // can dispatch from it, so there is no write to check and no reach to load.
    return [];
  }

  const calls: RequestedCall[] = [];
  for (const entry of Array.isArray(body) ? body : [body]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const message = entry as { jsonrpc?: unknown; method?: unknown; params?: unknown };
    if (message.jsonrpc !== '2.0' || message.method !== 'tools/call') continue;
    const params =
      typeof message.params === 'object' && message.params !== null ? (message.params as Record<string, unknown>) : {};
    if (typeof params.name !== 'string' || params.name === '') continue;
    // The same reading the protocol layer makes of `arguments`, so the price is computed from what the tool receives.
    const args =
      typeof params.arguments === 'object' && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {};
    calls.push({ name: params.name, args });
  }
  return calls;
}

/** How many messages one request body carries; `0` when it is absent, unparseable or not a batch-shaped body. */
async function requestedBatchSize(request: Request): Promise<number> {
  if (request.method !== 'POST') return 0;
  try {
    const body: unknown = await request.clone().json();
    return Array.isArray(body) ? body.length : 1;
  } catch {
    return 0;
  }
}

/** What the daily charge of a tool call left behind, for the usage notice that may follow it. */
export interface UsageCharge {
  tenantId: string;
  /** The pool after the charge, the limit it was decided against and the next boundary. */
  used: number;
  limit: number;
  resetAt: string;
  /** The one clock reading the charge was made at. */
  now: Date;
}

/**
 * `release`, `releaseHost` and `renew` are present only for a render that
 * reserved the per-tenant slot and the global host slot. The caller that
 * dispatches the request must call both releases in a `finally`, host slot
 * first, and `renew` before each tool entry while the batch is still running;
 * the gate returns them itself on every refusal after the acquire, and never
 * hands either out on a failed admission.
 */
export type GateOutcome =
  | {
      ok: true;
      access: ZoteroAccess;
      /** Returns the global render host slot; present exactly when `release` is. */
      releaseHost?: () => Promise<void>;
      /** Returns the per-tenant render slot. */
      release?: () => Promise<void>;
      /**
       * Refreshes both render leases so a long sequential batch stays admitted
       * past the TTL; present exactly when `releaseHost` is.
       */
      renew?: () => Promise<void>;
      /** What the daily charge left behind; present exactly when a tool call was charged. */
      charge?: UsageCharge;
      /**
       * The tenant's own `boost_until`, carried so the notice can speak about it
       * without a second read. Present on the tenant path, absent for the
       * operator's shared token, which names no tenant and is never boosted.
       */
      boostUntil?: number | null;
    }
  | { ok: false; response: Response };

/** The scope one request needs: any write tool needs `zotero.write`, everything else `zotero.read`. */
function requiredScope(toolNames: string[]): string {
  return toolNames.some(changesZotero) ? WRITE_SCOPE : READ_SCOPE;
}

/** A render's two reservations: the tenant's admission slot, then the global host slot. */
interface RenderReservation {
  lease: RenderLease;
  host: HostLease;
}

/**
 * Take the per-tenant slot (admission), then the global host slot (ordering).
 *
 * `null` is the per-tenant refusal, which never reaches the queue. A host
 * refusal returns its response and hands the per-tenant slot back before it
 * leaves: a leaked admission slot would hold that tenant at four until the
 * alarm, so a busy host would starve the tenant it merely made wait.
 */
async function reserveRender(env: Env, tenantId: string): Promise<RenderReservation | { response: Response } | null> {
  const lease = await acquireRender(env, tenantId);
  if (lease === null) return null;

  let host: HostLease | null = null;
  try {
    const outcome = await acquireHostSlot(env, tenantId);
    if (!outcome.ok) return { response: outcome.response };
    host = outcome.lease;
    return { lease, host };
  } finally {
    if (host === null) {
      await releaseRender(env, tenantId, lease).catch((failure) => {
        // The alarm is the backstop; losing the original refusal to a cleanup
        // error would be worse than leaking the slot for 120 seconds.
        console.error('render slot release failed; the alarm will reclaim it', failure);
      });
    }
  }
}

/**
 * The part of the gate a tenant reached by either credential still passes:
 * the credential opens, the tenant's own policy allows the operation, and a
 * tool call loads the reachable set. Nothing here dispatches a tool, and
 * nothing reaches Zotero until every check above it has passed.
 */
async function continueWithTenant(
  tenant: Tenant,
  request: Request,
  env: Env,
  repository: TenantsRepository,
  keyring: MasterKeyring,
): Promise<GateOutcome> {
  // A suspended tenant is indistinguishable from one that does not exist: both
  // are 401 with the same body, and neither reaches the credential row.
  if (tenant.status === 'suspended') return { ok: false, response: unauthorized() };

  // The beta is open, so the fact is recorded rather than demanded: a tenant
  // seen for the first time gets its row here, before anything is charged.
  await admitIfNeeded(env, tenant.id);

  const credential = await repository.getActiveCredential(tenant.id);
  if (credential === null) return { ok: false, response: refused(403, NO_KEY) };

  const decrypted = await decryptKey({
    ciphertext: credential.ciphertext,
    iv: credential.iv,
    tenantId: tenant.id,
    keyVersion: credential.keyVersion,
    masterKeys: keyring,
  });
  // One answer for a revoked row, a moved ciphertext and a corrupt one.
  if (!decrypted.ok) return { ok: false, response: refused(403, NO_KEY) };

  const access: ZoteroAccess = {
    mode: 'tenant',
    apiKey: decrypted.plaintext,
    tenantId: tenant.id,
    keyVersion: credential.keyVersion,
    // Stated explicitly so no caller can read absence as permission: the tool
    // and client write guards require literally `true`.
    writesOptIn: tenant.writesOptIn === true,
    writeConcurrency: resolveWriteConcurrency(env),
  };

  const requested = (await requestedToolCalls(request)).filter((call) => findTool(call.name) !== undefined);
  const calledTools = requested.map((call) => call.name);
  const writeTool = calledTools.find(changesZotero);
  if (writeTool !== undefined) {
    // Two gates meet here, and neither replaces the other. The OAuth scope was
    // checked in `authorizeOAuthRequest` before this point; this is the
    // tenant's own opt-in, which a hand-provisioned tenant token never had to
    // pass. A `zotero.write` grant for a tenant that never opted in still stops
    // on the next line. Policy before reach: a refused write performs no
    // Zotero request at all, not even the metadata fetch `tenantReach` reuses.
    if (tenant.status === 'read_only') return { ok: false, response: refused(403, READ_ONLY_WRITE) };
    if (!tenant.writesOptIn) return { ok: false, response: refused(403, NO_WRITE_OPT_IN) };
  }

  // A request with no tool call (list, initialize) costs nothing and reserves
  // nothing.
  if (calledTools.length === 0) return { ok: true, access };

  // A batch over the bound is refused by `handleMcpPost` before anything is
  // dispatched, so it is not charged: charging N calls for a request that runs
  // none of them would bill the tenant for the attack's own refusal.
  if ((await requestedBatchSize(request)) > MAX_BATCH) return { ok: true, access };

  // One kind per tool call actually dispatched, so the weight and the pacing
  // scale with the work: a batch of three renders is three render weights, not
  // one. A render in the request still takes ONE render slot, because a batch
  // dispatches its entries one after another and so holds the renderer once
  // at a time; the slot is concurrency, the charge is volume.
  //
  // A call is priced by the Zotero requests it can make, not by arriving once: a batched call is one read per key, a
  // search that can fetch several pages is one per page it can fetch, and a write is its Zotero writes plus the
  // version reads and the read-back that verify them (`toolReadUnits`, the same parser the tool runs), decided here
  // from the request alone so batching cannot get more of Zotero than it paid for, on the bucket or on the cap.
  const kinds = requested.flatMap((call): UsageKind[] =>
    call.name === RENDER_TOOL_NAME
      ? ['render']
      : Array.from({ length: toolReadUnits(call.name, call.args) }, (): UsageKind => 'read'),
  );
  const kind: UsageKind = kinds.includes('render') ? 'render' : 'read';

  // Admission first, ordering second. The per-tenant ceiling is admission and
  // it never waits: a fifth render is refused before it can take a place in
  // the global queue. Past it, `reserveRender` waits (briefly) for the single
  // render host. Neither refusal is work done, so the daily counter is not
  // touched; the operator path never reaches this function and is uncapped.
  const reservation = kind === 'render' ? await reserveRender(env, tenant.id) : null;
  if (reservation !== null && 'response' in reservation) return { ok: false, response: reservation.response };
  if (kind === 'render' && reservation === null) return { ok: false, response: concurrencyRefused() };

  // From here both slots must be returned on every path that does not hand
  // them to the dispatcher. `handedOff` is what makes that exact: a successful
  // return transfers the releases to `index.ts`, which owns the dispatch
  // boundary, host slot first because it was taken second.
  let handedOff = false;
  try {
    // Pacing comes before the daily charge, and both before any upstream
    // request. A burst stopped here must spend no budget: the starvation this
    // exists to prevent is a tenant that spends its day's allowance in a minute
    // and then fails its own renders on the cap for the rest of the day.
    //
    // After the render slot, deliberately. A busy renderer is a queue wait, and
    // a retry against it must not cost the tenant twenty tokens each time — so
    // the slot answers first and this answers second. The refusal returns from
    // inside the `try` so the `finally` releases any slot already taken.
    // One clock reading for both checks, and the boost is decided against it.
    const now = new Date();
    const limits = effectiveLimits(tenant.boostUntil, now);
    // One statement prices the whole batch, at the sum of its entries' weights:
    // a refusal moves nothing — no daily unit spent, no bucket token drawn — so
    // a batch refused part-way through can no longer charge the calls before
    // the refusal.
    const pace = await consumeRate(env.DB, tenant.id, kinds, now, limits.rateBurst, limits.rateRefillPerSecond);
    if (!pace.allowed) return { ok: false, response: rateRefused(pace) };

    // Consume the tenant's daily budget before any Zotero or renderer request:
    // one charge for the admitted request, a render at the render weight and
    // everything else one read. A refusal therefore reaches neither upstream,
    // and the tool handler never charges again.
    const decision = await consumeUsage(env.DB, tenant.id, kinds, now, limits);
    if (!decision.allowed) return { ok: false, response: capRefused(decision) };

    try {
      access.reach = await tenantReach(access, request.signal);
    } catch (failure) {
      if (failure instanceof ZoteroError && (failure.status === 401 || failure.status === 403)) {
        // The key was revoked at Zotero. Record it so the next request refuses
        // before decrypting, and answer as we do for any unusable key.
        await repository.revokeCredential(tenant.id);
        return { ok: false, response: refused(403, NO_KEY) };
      }
      return { ok: false, response: refused(502, UPSTREAM_DOWN) };
    }

    handedOff = true;
    const charge: UsageCharge = {
      tenantId: tenant.id,
      used: decision.used,
      limit: decision.limit,
      resetAt: decision.resetAt,
      now,
    };
    if (reservation === null) return { ok: true, access, charge, boostUntil: tenant.boostUntil };
    return {
      ok: true,
      access,
      charge,
      boostUntil: tenant.boostUntil,
      release: () => releaseRender(env, tenant.id, reservation.lease),
      releaseHost: () => releaseHostSlot(env, reservation.host),
      renew: async () => {
        const [slot, host] = await Promise.all([
          renewRender(env, tenant.id, reservation.lease).catch((failure) => {
            // The alarm is the backstop; a failed renewal must not abort a
            // render that is already running under the lease.
            console.error('render slot renewal failed; the alarm will reclaim it', failure);
            return false;
          }),
          renewHostSlot(env, reservation.host).catch((failure) => {
            console.error('render host slot renewal failed; the alarm will reclaim it', failure);
            return false;
          }),
        ]);
        if (!slot) console.error('render slot renewal refused; the slot was already reclaimable');
        if (!host) console.error('render host slot renewal refused; the host was already reclaimable');
      },
    };
  } finally {
    if (reservation !== null && !handedOff) {
      await releaseHostSlot(env, reservation.host).catch((failure) => {
        // The alarm is the backstop; losing the original refusal to a cleanup
        // error would be worse than leaking the host for 120 seconds.
        console.error('render host slot release failed; the alarm will reclaim it', failure);
      });
      await releaseRender(env, tenant.id, reservation.lease).catch((failure) => {
        console.error('render slot release failed; the alarm will reclaim it', failure);
      });
    }
  }
}

/**
 * Authenticate a hand-provisioned tenant token. This is the path the pilot and
 * the isolation suite use, and it stays byte-for-byte as it was: the operator's
 * shared token is refused, the hash names the tenant, and a suspended tenant is
 * a 401 indistinguishable from an unknown token.
 */
export async function authorizeTenantRequest(request: Request, env: Env): Promise<GateOutcome> {
  const keyring = parseKeyring(env.ZOTERO_KEYRING);

  const token = presentedToken(request);
  if (token === null || token === '') return { ok: false, response: unauthorized() };

  // The operator's shared token must never name a tenant: if it did, one leaked
  // deployment secret would open every library the service can reach.
  if (env.MCP_AUTH_TOKEN && (await tokensMatch(token, env.MCP_AUTH_TOKEN))) {
    return { ok: false, response: unauthorized() };
  }

  const tokenHash = await sha256Hex(token);
  const repository = new TenantsRepository(env.DB);
  const found = await repository.findTenantByTokenHash(tokenHash);
  if (found === null || !hashesMatch(found.tokenHash, tokenHash)) {
    return { ok: false, response: unauthorized() };
  }

  // A self-service token records that it was used, at most once an hour: the dashboard shows the time, so a token
  // nobody has used for months is visible as such. A failed write must not refuse a request that was authenticated.
  if (found.selfService) await recordTokenUse(repository, found.tokenHash, found.lastUsedAt);

  return continueWithTenant(found.tenant, request, env, repository, keyring);
}

async function recordTokenUse(
  repository: TenantsRepository,
  tokenHash: string,
  lastUsedAt: number | null,
): Promise<void> {
  const now = Date.now();
  if (lastUsedAt !== null && now - lastUsedAt < ACCESS_TOKEN_USED_STEP_MS) return;
  try {
    await repository.touchAccessToken(tokenHash, now);
  } catch (failure) {
    console.error('access token: could not record its use', failure);
  }
}

/**
 * Authenticate an OAuth access token the resource server already validated
 * over the `AUTH` Service Binding. The subject is the numeric account id the
 * authorization server set as the provider's `userId`; it must name an existing
 * tenant, and an unknown subject is a 401 — never a new tenant.
 *
 * The scope check is the outer layer; `continueWithTenant` still applies the
 * tenant's own write policy underneath it.
 */
export async function authorizeOAuthRequest(request: Request, env: Env, auth: OAuthResourceAuth): Promise<GateOutcome> {
  const keyring = parseKeyring(env.ZOTERO_KEYRING);

  const subject = auth.userId;
  if (subject === undefined || !/^[1-9]\d*$/.test(subject)) return { ok: false, response: unauthorized() };

  const tenant = await tenantForAccount(env.DB, Number(subject));
  if (tenant === null) return { ok: false, response: unauthorized() };

  const scope = requiredScope((await requestedToolCalls(request)).map((call) => call.name));
  if (!auth.scope.includes(scope)) {
    return { ok: false, response: insufficientScope(auth, [scope]) };
  }

  return continueWithTenant(tenant, request, env, new TenantsRepository(env.DB), keyring);
}
