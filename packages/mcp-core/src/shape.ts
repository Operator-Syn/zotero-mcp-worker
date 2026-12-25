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
  linkMode?: string;
  note?: string;
}

/**
 * An annotation child of a PDF attachment, as the Web API exposes it. Every
 * `annotation*` field is optional: a highlight carries text and a position, a
 * bare note on the page may carry only a comment.
 */
export interface ZoteroAnnotationItem {
  key: string;
  version?: number;
  data: {
    key: string;
    itemType: string;
    annotationType?: string;
    annotationText?: string;
    annotationComment?: string;
    annotationColor?: string;
    annotationPageLabel?: string;
    annotationPosition?: string;
    annotationSortIndex?: string;
    annotationAuthorName?: string;
  };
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

/**
 * The named entities a Zotero note realistically carries: the XML five, the
 * punctuation Zotero's editor emits, and the accented letters that appear in
 * author names. Anything absent is left as written rather than guessed at.
 */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  middot: '·',
  bull: '•',
  times: '×',
  laquo: '«',
  raquo: '»',
  aacute: 'á',
  agrave: 'à',
  acirc: 'â',
  atilde: 'ã',
  auml: 'ä',
  aring: 'å',
  aelig: 'æ',
  ccedil: 'ç',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  euml: 'ë',
  iacute: 'í',
  igrave: 'ì',
  icirc: 'î',
  iuml: 'ï',
  ntilde: 'ñ',
  oacute: 'ó',
  ograve: 'ò',
  ocirc: 'ô',
  otilde: 'õ',
  ouml: 'ö',
  oslash: 'ø',
  uacute: 'ú',
  ugrave: 'ù',
  ucirc: 'û',
  uuml: 'ü',
  yacute: 'ý',
  szlig: 'ß',
};

/** Decode common named entities plus numeric (decimal and hex) references. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, entity: string) => {
    if (entity.startsWith('#')) {
      const hex = entity[1] === 'x' || entity[1] === 'X';
      const code = Number.parseInt(hex ? entity.slice(2) : entity.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      return String.fromCodePoint(code);
    }
    // HTML entity names are case-sensitive: an uppercase name that is not in the
    // table is left as written rather than silently lowercased into a wrong glyph.
    return NAMED_ENTITIES[entity] ?? match;
  });
}

/**
 * HTML → plain text for a note: a note is prose, so block boundaries become
 * newlines instead of spaces. Script and style bodies are dropped whole, and
 * runs of blank lines collapse — an LLM reading the text needs none of it.
 */
export function noteHtmlToText(html: string): string {
  const withoutHidden = html
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(script|style)\b[^>]*\/?>/gi, ' ');
  const withBreaks = withoutHidden
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote|pre|section|article|table|ul|ol)\s*>/gi, '\n')
    .replace(/<(li|tr|h[1-6])\b[^>]*>/gi, '\n');
  return decodeEntities(withBreaks.replace(/<[^>]*>/g, ''))
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Truncate long text with an explicit marker instead of silently cutting it. */
export function clip(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}
