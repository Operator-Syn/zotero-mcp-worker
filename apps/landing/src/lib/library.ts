export type Permission = 'read' | 'write';

export interface Library {
  readonly kind: 'user' | 'group';
  readonly id: string;
  readonly name: string;
  readonly permissions: readonly Permission[];
}

export type Resolution =
  | { readonly status: 'found'; readonly library: Library }
  | { readonly status: 'refused'; readonly reason: 'ambiguous' | 'unavailable'; readonly message: string };

/** `user`, `mine`, `me` and `0` all mean the account's own library. */
const OWN_ALIASES: ReadonlySet<string> = new Set(['user', 'mine', 'me', '0']);
const PATH_LIKE = /[/\\?#]/;
const PREFIXED = /^(?:users?|groups?)\s*:/i;
const NUMERIC = /^\d+$/;

/** The one list a refusal always carries, so a wrong guess never needs a second call to correct. */
export function describeLibraries(libraries: readonly Library[]): string {
  if (libraries.length === 0) return 'none';
  return libraries
    .map((library) => (library.kind === 'user' ? `user ${library.id}` : `group ${library.id} "${library.name}"`))
    .join('; ');
}

function refuse(libraries: readonly Library[]): Resolution {
  return {
    status: 'refused',
    reason: 'unavailable',
    message: `Library not available to this account. Libraries you can use: ${describeLibraries(libraries)}`,
  };
}

/**
 * Resolve what the assistant typed to one library, by the order the server uses: trim, the aliases for your own
 * library, an exact numeric id, an exact name, then a unique case-insensitive substring. Anything else is refused
 * with the list of libraries that do exist; nothing falls back to a different library.
 */
export function resolveLibrary(selector: string | undefined, libraries: readonly Library[]): Resolution {
  const own = libraries.find((library) => library.kind === 'user');
  const groups = libraries.filter((library) => library.kind === 'group');
  const raw = (selector ?? '').trim();

  if (raw === '' || OWN_ALIASES.has(raw.toLowerCase())) {
    return own ? { status: 'found', library: own } : refuse(libraries);
  }
  if (PATH_LIKE.test(raw) || raw.includes('..') || PREFIXED.test(raw)) return refuse(libraries);

  if (NUMERIC.test(raw)) {
    if (own && raw === own.id) return { status: 'found', library: own };
    const byId = groups.find((group) => group.id === raw);
    return byId ? { status: 'found', library: byId } : refuse(libraries);
  }

  const lower = raw.toLowerCase();
  const exact = groups.filter((group) => group.name.toLowerCase() === lower);
  const matches = exact.length > 0 ? exact : groups.filter((group) => group.name.toLowerCase().includes(lower));
  const [only, second] = matches;

  if (only && second === undefined) return { status: 'found', library: only };
  if (only && second) {
    const names = matches.map((group) => `"${group.name}"`).join(', ');
    return {
      status: 'refused',
      reason: 'ambiguous',
      message: `Library "${raw}" is ambiguous (matches ${names}). Libraries you can use: ${describeLibraries(libraries)}`,
    };
  }
  return refuse(libraries);
}
