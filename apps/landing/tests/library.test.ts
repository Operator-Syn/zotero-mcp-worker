import { describe, expect, it } from 'vitest';
import { LIBRARIES } from '~/content/demo';
import { describeLibraries, resolveLibrary } from '~/lib/library';

function foundName(selector: string | undefined): string | undefined {
  const result = resolveLibrary(selector, LIBRARIES);
  return result.status === 'found' ? result.library.name : undefined;
}

describe('resolveLibrary', () => {
  it('treats an empty selector and the aliases as your own library', () => {
    for (const selector of [undefined, '', '  ', 'me', 'MINE', 'user', '0']) {
      expect(foundName(selector)).toBe('My Library');
    }
  });

  it('matches a group by exact numeric id, and only by exact string', () => {
    expect(foundName('5550101')).toBe('Thesis Group');
    expect(foundName(' 5550101 ')).toBe('Thesis Group');
    expect(foundName('05550101')).toBeUndefined();
    expect(foundName('1000001')).toBe('My Library');
  });

  it('prefers an exact name over a substring, ignoring case', () => {
    expect(foundName('thesis group')).toBe('Thesis Group');
  });

  it('accepts a unique substring', () => {
    expect(foundName('reading')).toBe('Reading Circle');
  });

  it('refuses an ambiguous substring and lists what exists', () => {
    const result = resolveLibrary('thesis', LIBRARIES);
    expect(result).toMatchObject({ status: 'refused', reason: 'ambiguous' });
    if (result.status === 'refused') {
      expect(result.message).toContain('"Thesis Group", "Thesis Archive 2021"');
      expect(result.message).toContain(describeLibraries(LIBRARIES));
    }
  });

  it('refuses a name or id that is not reachable, with the same message each time', () => {
    const unknownName = resolveLibrary('Nope', LIBRARIES);
    const unknownId = resolveLibrary('9999', LIBRARIES);
    expect(unknownName).toMatchObject({ status: 'refused', reason: 'unavailable' });
    expect(unknownId).toEqual(unknownName);
  });

  it('refuses path-like and prefixed selectors instead of interpreting them', () => {
    for (const selector of ['../5550101', 'groups/5550101', 'group:5550101', 'user: 1000001', '5550101?x=1']) {
      expect(resolveLibrary(selector, LIBRARIES).status).toBe('refused');
    }
  });

  it('never falls back to another library', () => {
    expect(resolveLibrary('Nope', [])).toMatchObject({ status: 'refused' });
    expect(resolveLibrary('', [])).toMatchObject({ status: 'refused' });
  });
});
