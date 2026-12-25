import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpCoreEnv } from '../src/env';
import { noteHtmlToText } from '../src/shape';
import { findTool } from '../src/tools';
import { clearLibraryCache } from '../src/zotero';

/**
 * Item-detail reads: children, notes and PDF annotations. Zotero is stubbed at
 * the global fetch boundary, so these pin the request path and the text a model
 * reads, not the library's contents. The test env's deployment default is group
 * 6767052 (wrangler.jsonc), so an omitted `library` costs no discovery call.
 */

const DEFAULT_LIBRARY = '/groups/6767052';

interface Call {
  method: string;
  url: URL;
}

let calls: Call[] = [];

function stubFetch(handler: (url: URL) => Response): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push({ method: init?.method ?? 'GET', url });
      return handler(url);
    }),
  );
}

function tool(name: string) {
  const found = findTool(name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

const run = (name: string, args: Record<string, unknown>) => tool(name).run(env as unknown as McpCoreEnv, args);

/** Asserts rejection and returns the message. */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the tool to reject, but it resolved');
}

const item = (key: string, data: Record<string, unknown>) => ({ key, version: 1, data: { key, ...data } });
const json = (body: unknown) => Response.json(body);

beforeEach(() => {
  calls = [];
  clearLibraryCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('noteHtmlToText', () => {
  it('drops script and style bodies, keeps paragraphs and decodes entities', () => {
    expect(
      noteHtmlToText(
        '<div>Findings &amp; limits</div><script>alert("x")</script><style>p{color:red}</style>' +
          '<p>First line.</p><p>Second&nbsp;line &#8212; done.</p>',
      ),
    ).toBe('Findings & limits\nFirst line.\nSecond line — done.');
  });

  it('decodes named accents and hex references', () => {
    expect(noteHtmlToText('<p>Fran&ccedil;ois &#x2014; caf&eacute;</p>')).toBe('François — café');
  });

  it('leaves an entity it does not know as written', () => {
    expect(noteHtmlToText('<p>&Uuml;ber &bogus;</p>')).toBe('&Uuml;ber &bogus;');
  });

  it('collapses runs of blank lines', () => {
    expect(noteHtmlToText('<p>a</p><p></p><p></p><p>b</p>')).toBe('a\n\nb');
  });
});

describe('zotero_list_children', () => {
  it('reports one attachment and one note in the expected shape', async () => {
    stubFetch(() =>
      json([
        item('CTZ6FZ8W', {
          itemType: 'attachment',
          filename: 'rodio-2023.pdf',
          contentType: 'application/pdf',
          linkMode: 'imported_file',
        }),
        item('ZAIPDMPU', { itemType: 'note', note: `<div>${'Findings and limits. '.repeat(20)}</div>` }),
      ]),
    );

    const text = await run('zotero_list_children', { itemKey: 'XAAY76XG' });

    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url.pathname).toBe(`${DEFAULT_LIBRARY}/items/XAAY76XG/children`);
    expect(text).toContain('XAAY76XG has 2 child items: 1 attachment, 1 note.');
    expect(text).toContain('CTZ6FZ8W | attachment | rodio-2023.pdf | application/pdf | imported_file');
    expect(text).toMatch(/ZAIPDMPU \| note \| Findings and limits\./);
    expect(text).toContain('… [truncated]');
  });

  it('says plainly when an item has no child items', async () => {
    stubFetch(() => json([]));

    const text = await run('zotero_list_children', { itemKey: 'Z94LDDCD' });

    expect(text).toContain('Z94LDDCD has no child items');
    expect(text).toContain('No attachments exist');
  });

  it('says specifically when there are children but no attachments', async () => {
    stubFetch(() => json([item('NOTE0001', { itemType: 'note', note: '<p>Just a note.</p>' })]));

    const text = await run('zotero_list_children', { itemKey: 'XAAY76XG' });

    expect(text).toContain('has 1 child item: 0 attachments, 1 note.');
    expect(text).toContain('No attachments exist');
    expect(text).not.toContain(' | attachment | ');
  });
});

describe('zotero_get_note', () => {
  const HTML =
    '<div>Findings &amp; limits</div><script>alert("x")</script><style>p{color:red}</style>' +
    '<p>First line.</p><p>Second&nbsp;line &#8212; done.</p>';

  it('returns readable plain text by default', async () => {
    stubFetch(() => json(item('NOTE0001', { itemType: 'note', note: HTML })));

    const text = await run('zotero_get_note', { noteKey: 'NOTE0001' });

    expect(calls[0]?.url.pathname).toBe(`${DEFAULT_LIBRARY}/items/NOTE0001`);
    expect(text).toBe('Findings & limits\nFirst line.\nSecond line — done.');
  });

  it('returns the stored HTML untouched when format is html', async () => {
    stubFetch(() => json(item('NOTE0001', { itemType: 'note', note: HTML })));

    expect(await run('zotero_get_note', { noteKey: 'NOTE0001', format: 'html' })).toBe(HTML);
  });

  it('refuses a key that is not a note with an actionable message', async () => {
    stubFetch(() => json(item('ITEM0001', { itemType: 'journalArticle' })));

    const message = await rejection(run('zotero_get_note', { noteKey: 'ITEM0001' }));

    expect(message).toContain('not a note');
    expect(message).toContain('zotero_list_children');
  });

  it('rejects an unknown format rather than ignoring it', async () => {
    stubFetch(() => json(item('NOTE0001', { itemType: 'note', note: '<p>x</p>' })));

    const message = await rejection(run('zotero_get_note', { noteKey: 'NOTE0001', format: 'markdown' }));

    expect(message).toContain('"format" must be one of: text, html');
    expect(calls).toHaveLength(0);
  });
});

describe('zotero_get_annotations', () => {
  const ATTACHMENT = item('CTZ6FZ8W', {
    itemType: 'attachment',
    filename: 'rodio-2023.pdf',
    contentType: 'application/pdf',
  });

  /** Answers the attachment record, then the annotation children. */
  function stubAttachment(annotations: unknown[]): void {
    stubFetch((url) => (url.pathname.endsWith('/children') ? json(annotations) : json(ATTACHMENT)));
  }

  it('reports zero annotations in words, not as an empty success', async () => {
    stubAttachment([]);

    const text = await run('zotero_get_annotations', { attachmentKey: 'CTZ6FZ8W' });

    expect(calls.at(-1)?.url.pathname).toBe(`${DEFAULT_LIBRARY}/items/CTZ6FZ8W/children`);
    expect(calls.at(-1)?.url.searchParams.get('itemType')).toBe('annotation');
    expect(text).toBe(
      'CTZ6FZ8W (rodio-2023.pdf) has no annotations — the PDF is held, but nothing is highlighted or commented.',
    );
  });

  it('refuses a key that is not an attachment with an actionable message', async () => {
    stubFetch(() => json(item('XAAY76XG', { itemType: 'journalArticle' })));

    const message = await rejection(run('zotero_get_annotations', { attachmentKey: 'XAAY76XG' }));

    expect(message).toContain('not an attachment');
    expect(message).toContain('zotero_list_children');
  });

  it('reports one line per annotation with page, colour, quote and comment', async () => {
    stubAttachment([
      {
        key: 'ANN00001',
        version: 1,
        data: {
          key: 'ANN00001',
          itemType: 'annotation',
          annotationType: 'highlight',
          annotationText: 'The quote',
          annotationComment: 'Why it matters',
          annotationColor: '#ffd400',
          annotationPageLabel: '4',
          annotationPosition: '{"pageIndex":3,"rects":[]}',
        },
      },
      {
        key: 'ANN00002',
        version: 1,
        data: {
          key: 'ANN00002',
          itemType: 'annotation',
          annotationType: 'note',
          annotationComment: 'Page note',
          annotationPosition: 'not json',
        },
      },
    ]);

    const text = await run('zotero_get_annotations', { attachmentKey: 'CTZ6FZ8W' });

    expect(text).toContain('2 annotations on CTZ6FZ8W (rodio-2023.pdf).');
    expect(text).toContain(
      'ANN00001 | highlight | #ffd400 | p. 4 | pageIndex 3 | "The quote" | comment: Why it matters',
    );
    expect(text).toContain('ANN00002 | note | no color | (no page label) | (no quoted text) | comment: Page note');
  });

  it('clips a long quote with an explicit marker', async () => {
    stubAttachment([
      {
        key: 'ANN00003',
        version: 1,
        data: {
          key: 'ANN00003',
          itemType: 'annotation',
          annotationType: 'highlight',
          annotationText: 'x'.repeat(400),
          annotationColor: '#a28ae5',
          annotationPageLabel: '7',
          annotationPosition: '{"pageIndex":6}',
        },
      },
    ]);

    const text = await run('zotero_get_annotations', { attachmentKey: 'CTZ6FZ8W' });

    expect(text).toContain('… [truncated]');
    expect(text).not.toContain('x'.repeat(400));
  });
});
