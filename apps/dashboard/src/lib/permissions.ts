import type { Library, Permissions } from './api';

export interface Grant {
  readonly label: string;
  readonly allowed: boolean;
}

/**
 * What Zotero reports a key may do, in plain words. Every row is something the key document actually says; a grant the
 * key does not carry is listed as not allowed rather than left out, so a read-only key reads as read-only.
 */
export function describeGrants(permissions: Permissions): readonly Grant[] {
  const grants: Grant[] = [
    { label: 'Read your library', allowed: permissions.user.library },
    { label: 'Make changes to your library', allowed: permissions.user.write },
    { label: 'Access your notes', allowed: permissions.user.notes },
    { label: 'Access your attached files', allowed: permissions.user.files },
  ];
  const everyGroup = permissions.groups.all;
  if (everyGroup !== undefined) {
    grants.push(
      { label: 'Read all your group libraries', allowed: everyGroup.library },
      { label: 'Make changes to all your group libraries', allowed: everyGroup.write },
    );
  }
  return grants;
}

/** A library's name as the API gave it, or, when it gave none, a label made only of its own type and id. */
export function libraryName(library: Library): string {
  if (library.name !== '') return library.name;
  return library.type === 'user' ? `Zotero user ${library.id}` : `Group ${library.id}`;
}

export function libraryKind(library: Library): string {
  return library.type === 'user' ? 'Your library' : 'Group library';
}

export function libraryAccess(library: Library): string {
  return library.permissions.write ? 'Read and make changes' : 'Read only';
}
