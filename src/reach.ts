/**
 * Selector -> library resolution, decided only against what the caller's key can
 * actually reach. Pure by construction: no fetch, no env, no clock, no import of
 * `zotero.ts`, so a deployment default has no path into this module.
 *
 * The caller supplies `/keys/current`'s `access` and `/users/<id>/groups`
 * membership; nothing here discovers or assumes either.
 */

export interface ReachPermissions {
  library?: boolean;
  write?: boolean;
  files?: boolean;
  notes?: boolean;
}

export interface ReachAccess {
  user?: ReachPermissions;
  /** Group id -> permissions. The special key `all` is Zotero's wildcard grant. */
  groups?: Record<string, ReachPermissions>;
}

export interface ReachGroup {
  id: string | number;
  name: string;
}

export interface ReachInput {
  /** The account's own Zotero user id, from `/keys/current`. */
  userID: string | number;
  /** The key's permissions, from `/keys/current`. */
  access: ReachAccess;
  /** Library membership, from `/users/<userID>/groups`. Names come from here. */
  groups: readonly ReachGroup[];
  /** The model-supplied library argument. Omitted means the account's own library. */
  selector?: string | null;
}

export interface ReachTarget {
  type: 'user' | 'group';
  id: string;
  name?: string;
}

export type ReachResult = { ok: true; target: ReachTarget } | { ok: false; error: string };

/** One refusal for every unreachable or nonexistent selector: no existence oracle. */
const DENY_PREFIX = 'Library not available to this account. Libraries you can use:';

/** `user`, `mine`, `me` and `0` all mean the account's own library. */
const USER_SELECTOR: Record<string, true> = { user: true, mine: true, me: true, '0': true };

/** Values that are routes to some other library, never a library selector. */
const PATH_LIKE = /[/\\?#]/;
const PREFIXED = /^(?:users?|groups?)\s*:/i;

function groupAllowed(access: ReachAccess, id: string): boolean {
  const direct = access.groups?.[id];
  if (direct !== undefined) return direct.library === true;
  return access.groups?.all?.library === true;
}

function reachableGroups(input: ReachInput): { id: string; name: string }[] {
  const seen = new Set<string>();
  const out: { id: string; name: string }[] = [];
  for (const group of input.groups) {
    const id = String(group.id);
    if (seen.has(id) || !groupAllowed(input.access, id)) continue;
    seen.add(id);
    out.push({ id, name: String(group.name ?? '') });
  }
  return out;
}

function availableText(input: ReachInput): string {
  const entries: string[] = [];
  if (input.access.user?.library === true) entries.push(`user ${String(input.userID)}`);
  for (const group of reachableGroups(input)) {
    entries.push(group.name === '' ? `group ${group.id}` : `group ${group.id} "${group.name}"`);
  }
  return entries.length === 0 ? 'none' : entries.join('; ');
}

function deny(input: ReachInput): ReachResult {
  return { ok: false, error: `${DENY_PREFIX} ${availableText(input)}` };
}

function ownTarget(input: ReachInput): ReachResult {
  if (input.access.user?.library !== true) return deny(input);
  return { ok: true, target: { type: 'user', id: String(input.userID) } };
}

/**
 * Resolve a selector against the caller's own library and the groups their key
 * can reach. Order: trim, user aliases, path-like shapes, exact numeric id,
 * exact name, then unique case-insensitive substring.
 *
 * Numeric ids compare as exact strings after trim: `111 ` is `111`, `0111` is
 * not. A numeric group id resolves only when it is both a listed membership and
 * reachable by the key.
 */
export function resolveReach(input: ReachInput): ReachResult {
  const raw = String(input.selector ?? '').trim();

  if (raw === '') return ownTarget(input);
  if (USER_SELECTOR[raw.toLowerCase()] === true) return ownTarget(input);
  if (PATH_LIKE.test(raw) || raw.includes('..') || PREFIXED.test(raw)) return deny(input);

  if (/^\d+$/.test(raw)) {
    if (raw === String(input.userID)) return ownTarget(input);
    const match = reachableGroups(input).find((group) => group.id === raw);
    return match ? { ok: true, target: { type: 'group', id: match.id, name: match.name } } : deny(input);
  }

  const lower = raw.toLowerCase();
  const reachable = reachableGroups(input).filter((group) => group.name !== '');
  const exact = reachable.filter((group) => group.name.toLowerCase() === lower);
  const matches = exact.length > 0 ? exact : reachable.filter((group) => group.name.toLowerCase().includes(lower));

  if (matches.length === 1 && matches[0]) {
    const only = matches[0];
    return { ok: true, target: { type: 'group', id: only.id, name: only.name } };
  }
  if (matches.length > 1) {
    const names = [...new Set(matches.map((group) => `"${group.name}"`))].join(', ');
    return {
      ok: false,
      error: `Library "${raw}" is ambiguous (matches ${names}). Libraries you can use: ${availableText(input)}`,
    };
  }
  return deny(input);
}
