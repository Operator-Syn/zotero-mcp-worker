/**
 * Shared types and output shaping for Zotero records.
 * Kept deliberately lossy: an LLM reading tool output does not need
 * `relations`, `libraryCatalog` or every empty optional field.
 */

export interface ZoteroCreator {
  creatorType?: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

export interface ZoteroItemData {
  key: string;
  version?: number;
  itemType: string;
  title?: string;
  creators?: ZoteroCreator[];
  date?: string;
  abstractNote?: string;
  publicationTitle?: string;
  proceedingsTitle?: string;
  bookTitle?: string;
  publisher?: string;
  DOI?: string;
  ISBN?: string;
  url?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  language?: string;
  collections?: string[];
  tags?: { tag: string }[];
  citationKey?: string;
  extra?: string;
  parentItem?: string;
  contentType?: string;
  filename?: string;
}

export interface ZoteroItem {
  key: string;
  version?: number;
  data: ZoteroItemData;
  meta?: { numChildren?: number; creatorSummary?: string; parsedDate?: string };
}

export interface ZoteroCollection {
  key: string;
  data: { key: string; name: string; parentCollection: string | false };
  meta?: { numItems?: number };
}

export interface ZoteroTag {
  tag: string;
  meta?: { type?: number; numItems?: number };
}

/** "Rodio, A." — falls back to a single-field creator name or "Unknown". */
export function firstCreator(data: ZoteroItemData): string {
  const creators = data.creators ?? [];
  if (creators.length === 0) return 'Unknown';
  const creator = creators[0];
  if (!creator) return 'Unknown';
  if (creator.name) return creator.name;
  const last = creator.lastName ?? '';
  const initial = creator.firstName ? `${creator.firstName.trim().charAt(0)}.` : '';
  const formatted = [last, initial].filter(Boolean).join(', ');
  return formatted || 'Unknown';
}

/** Four-digit year from Zotero's free-form `date`, or null. */
export function yearOf(data: ZoteroItemData): string | null {
  const match = /(\d{4})/.exec(data.date ?? '');
  return match?.[1] ?? null;
}

/** "Rodio et al. (2023)" — the shape a reader recognises in a sentence. */
export function authorYear(data: ZoteroItemData): string {
  const creators = data.creators ?? [];
  const year = yearOf(data);
  const lead =
    creators.length > 2
      ? `${firstCreator(data)} et al.`
      : creators.length === 2
        ? `${firstCreator(data)} & ${creators[1]?.lastName ?? creators[1]?.name ?? 'Unknown'}`
        : firstCreator(data);
  return year ? `${lead} (${year})` : lead;
}

/** One-line index entry: `KEY | Author (Year) | Title | type`. */
export function summaryLine(item: ZoteroItem): string {
  const data = item.data;
  const title = (data.title ?? '(untitled)').replace(/\s+/g, ' ').trim();
  return `${item.key} | ${authorYear(data)} | ${title} | ${data.itemType}`;
}

/** Where the work was published, if the record says. */
export function venueOf(data: ZoteroItemData): string | null {
  return data.publicationTitle ?? data.proceedingsTitle ?? data.bookTitle ?? data.publisher ?? null;
}

/** Minimal HTML → text for Zotero's rendered bibliography strings. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(div|p|li)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Truncate long text with an explicit marker instead of silently cutting it. */
export function clip(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}
