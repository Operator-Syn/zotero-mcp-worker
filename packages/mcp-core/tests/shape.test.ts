import { describe, expect, it } from 'vitest';
import { authorYear, clip, htmlToText, summaryLine, venueOf, yearOf } from '../src/shape';

const base = {
  key: 'AAAABBBB',
  itemType: 'journalArticle',
} as const;

describe('authorYear', () => {
  it('uses the surname and year for a single author', () => {
    expect(authorYear({ ...base, creators: [{ firstName: 'Ana', lastName: 'Rodio' }], date: '2023-06-01' })).toBe(
      'Rodio, A. (2023)',
    );
  });

  it('joins two authors with an ampersand', () => {
    expect(
      authorYear({
        ...base,
        creators: [
          { firstName: 'Ana', lastName: 'Rodio' },
          { firstName: 'Franco', lastName: 'Faticanti' },
        ],
        date: '2023',
      }),
    ).toBe('Rodio, A. & Faticanti (2023)');
  });

  it('collapses three or more authors to et al.', () => {
    expect(
      authorYear({
        ...base,
        creators: [
          { firstName: 'Ana', lastName: 'Rodio' },
          { firstName: 'Franco', lastName: 'Faticanti' },
          { firstName: 'Othmane', lastName: 'Marfoq' },
        ],
        date: '2023',
      }),
    ).toBe('Rodio, A. et al. (2023)');
  });

  it('falls back to a single-field creator name', () => {
    expect(authorYear({ ...base, creators: [{ name: 'World Health Organization' }], date: '2019' })).toBe(
      'World Health Organization (2019)',
    );
  });

  it('omits the year when the date has none', () => {
    expect(authorYear({ ...base, creators: [{ firstName: 'Ana', lastName: 'Rodio' }], date: 'forthcoming' })).toBe(
      'Rodio, A.',
    );
  });

  it('omits the initial when the record has no first name', () => {
    expect(authorYear({ ...base, creators: [{ lastName: 'Rodio' }], date: '2023' })).toBe('Rodio (2023)');
  });

  it('reports Unknown rather than inventing an author', () => {
    expect(authorYear({ ...base, creators: [] })).toBe('Unknown');
  });
});

describe('yearOf', () => {
  it('pulls a four-digit year out of a free-form date', () => {
    expect(yearOf({ ...base, date: 'June 1, 2023' })).toBe('2023');
  });

  it('returns null when there is no year', () => {
    expect(yearOf({ ...base, date: 'n.d.' })).toBeNull();
    expect(yearOf(base)).toBeNull();
  });
});

describe('venueOf', () => {
  it('prefers a journal over a publisher', () => {
    expect(venueOf({ ...base, publicationTitle: 'IEEE INFOCOM', publisher: 'IEEE' })).toBe('IEEE INFOCOM');
  });

  it('falls back through proceedings, book title and publisher', () => {
    expect(venueOf({ ...base, proceedingsTitle: 'Proc.' })).toBe('Proc.');
    expect(venueOf({ ...base, bookTitle: 'Book' })).toBe('Book');
    expect(venueOf({ ...base, publisher: 'IEEE' })).toBe('IEEE');
    expect(venueOf(base)).toBeNull();
  });
});

describe('summaryLine', () => {
  it('produces the KEY | author year | title | type line', () => {
    expect(
      summaryLine({
        key: 'AAAABBBB',
        data: {
          ...base,
          creators: [{ firstName: 'Ana', lastName: 'Rodio' }],
          date: '2023',
          title: 'A  paper\n on things',
        },
      }),
    ).toBe('AAAABBBB | Rodio, A. (2023) | A paper on things | journalArticle');
  });

  it('marks an untitled record instead of leaving a blank', () => {
    expect(summaryLine({ key: 'AAAABBBB', data: { ...base, creators: [] } })).toContain('(untitled)');
  });
});

describe('htmlToText', () => {
  it('strips markup and keeps the words', () => {
    expect(htmlToText('<div class="csl-entry">Rodio, A. <i>Paper</i>. 2023.</div>')).toBe('Rodio, A. Paper. 2023.');
  });

  it('decodes the entities Zotero emits', () => {
    expect(htmlToText('&amp; &lt;x&gt; &quot;q&quot; &nbsp;y')).toBe('& <x> "q" y');
  });

  it('decodes numeric entities', () => {
    expect(htmlToText('&#8217;')).toBe(String.fromCharCode(8217));
  });

  it('collapses the whitespace a rendered bibliography leaves behind', () => {
    expect(htmlToText('<div>a</div>\n\n<div>b</div>')).toBe('a b');
  });
});

describe('clip', () => {
  it('leaves short text alone', () => {
    expect(clip('abc', 10)).toEqual({ text: 'abc', truncated: false });
  });

  it('reports truncation rather than silently cutting', () => {
    expect(clip('abcdef', 3)).toEqual({ text: 'abc', truncated: true });
  });
});
