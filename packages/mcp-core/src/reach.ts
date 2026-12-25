/**
 * Selector -> library resolution, decided only against what the caller's key can
 * actually reach. Pure by construction: no fetch, no env, no clock, no import of
 * `zotero.ts`, so a deployment default has no path into this module.
 *
 * The caller supplies `/keys/current`'s `access` and `/users/<id>/groups`
 * membership; nothing here discovers or assumes either.
 *
 * A group's name is chosen by that group's admins and the refusal travels back into the assistant's context, so a name
 * is rendered as bounded, quoted data and never trusted (#211). Reach decides *which* libraries are available; it never
 * lets a name change the shape of the sentence that says so.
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

/** The longest a name may render to, in characters. */
const NAME_MAX = 80;

/**
 * Control and format characters, plus the two line separators: newlines and tabs, but also the bidi overrides that
 * reorder a line on screen and the zero-width characters that hide a word from a reader.
 */
const UNSAFE_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * A group name as it may appear in a refusal: one line, whitespace collapsed, capped at `NAME_MAX` characters.
 *
 * The name is chosen by the group's admins and the refusal travels back through the tool error into the assistant's
 * context (#211), so it is rendered as data and never trusted: this flattens it, and every caller quotes the result
 * with `JSON.stringify`, so a quote or a backslash inside a name cannot end the quoting early. Returns the empty string
 * when nothing survives, which callers render as the bare id — the same way an empty name already rendered. Matching
 * still runs against the raw name: only the rendering changed, never which group is reachable.
 */
function flatName(name: string): string {
  const flat = name.replace(UNSAFE_NAME, ' ').replace(/\s+/gu, ' ').trim();
  return flat.length > NAME_MAX ? `${flat.slice(0, NAME_MAX - 1)}…` : flat;
}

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
    const name = flatName(group.name);
    entries.push(name === '' ? `group ${group.id}` : `group ${group.id} ${JSON.stringify(name)}`);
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
    const names = [...new Set(matches.map((group) => JSON.stringify(flatName(group.name))))].join(', ');
    return {
      ok: false,
      error: `Library ${JSON.stringify(flatName(raw))} is ambiguous (matches ${names}). Libraries you can use: ${availableText(input)}`,
    };
  }
  return deny(input);
}
