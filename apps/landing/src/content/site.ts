/**
 * Where the interest-list form posts. `null` means no list exists yet: the form validates the address, says
 * plainly that nothing was sent, and never pretends otherwise. Set this to the endpoint's URL when one exists.
 * It is a public value; this workspace binds no secret.
 */
export const INTEREST_LIST_ACTION: string | null = null;

/** Working name, taken from the repository and the Worker's hostname. The product name is still undecided. */
export const WORKING_NAME = 'zotero-mcp';

export const SECTIONS = [
  { id: 'draft', label: 'The draft' },
  { id: 'how', label: 'How it reads' },
  { id: 'library', label: 'Which library' },
  { id: 'safety', label: 'Safe to write' },
  { id: 'tools', label: 'Works cited' },
  { id: 'submit', label: 'Submit' },
] as const;

export type SectionId = (typeof SECTIONS)[number]['id'];
