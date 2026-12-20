import type { Library } from '~/lib/library';
import type { DemoItem } from '~/lib/safety';
import type { ToolName } from './tools';

/**
 * Everything in this file is invented for the page. The page says so once, in the colophon, rather than stamping every demo. No author, title, key or
 * library here exists in anyone's Zotero. Replace it with real material only if it is real and permitted.
 */

export interface DemoAnswer {
  readonly citation: string;
  readonly tool: ToolName;
  readonly library: string;
  readonly quote?: string;
}

export interface MarginClaim {
  readonly id: string;
  readonly before: string;
  readonly claim: string;
  readonly after: string;
  readonly pen: string;
  readonly answer: DemoAnswer;
}

export const CLAIMS: readonly MarginClaim[] = [
  {
    id: 'validity',
    before: 'Purposive sampling is widely used in qualitative thesis work, and ',
    claim: 'its validity for small, specialised populations is well established',
    after: '.',
    pen: 'source?',
    answer: {
      citation:
        'Okafor, N. (2023). Purposive sampling in small-population research. Journal of Applied Research Methods, 14(2), 211–230.',
      tool: 'zotero_search',
      library: 'Thesis Group',
    },
  },
  {
    id: 'frame',
    before: 'We recruited participants across three campuses between 2021 and 2023, ',
    claim: 'which matches the sampling frame suggested for comparable studies',
    after: '.',
    pen: 'which studies?',
    answer: {
      citation:
        'Lindqvist, A., & Tan, M. (2021). Sampling frames for multi-campus qualitative studies. Higher Education Methods Review, 8(1), 45–67.',
      tool: 'zotero_get_item',
      library: 'Thesis Group',
    },
  },
  {
    id: 'saturation',
    before: 'Interviews continued ',
    claim: 'until thematic saturation was reached',
    after: ', at which point the corpus was frozen.',
    pen: 'says who?',
    answer: {
      citation: 'Barros, I. (2022). What saturation means in practice. Qualitative Inquiry Letters, 5(3), 101–118.',
      tool: 'zotero_fulltext',
      library: 'My Library',
      quote: 'p. 107: “saturation is a judgement, not a count.”',
    },
  },
];

export const LIBRARIES: readonly Library[] = [
  { kind: 'user', id: '1000001', name: 'My Library', permissions: ['read', 'write'] },
  { kind: 'group', id: '5550101', name: 'Thesis Group', permissions: ['read', 'write'] },
  { kind: 'group', id: '5550202', name: 'Reading Circle', permissions: ['read'] },
  { kind: 'group', id: '5550303', name: 'Thesis Archive 2021', permissions: ['read'] },
];

export interface SearchLine {
  readonly key: string;
  readonly author: string;
  readonly year: number;
  readonly title: string;
  readonly type: string;
}

export const SEARCH_RESULTS: Readonly<Record<string, readonly SearchLine[]>> = {
  '1000001': [
    {
      key: 'K7QX2M4R',
      author: 'Okafor',
      year: 2023,
      title: 'Purposive sampling in small-population research',
      type: 'journalArticle',
    },
    { key: 'T9NB3WHD', author: 'Ito', year: 2020, title: 'Field notes as data', type: 'book' },
    {
      key: 'M5CE9RAJ',
      author: 'Barros',
      year: 2022,
      title: 'What saturation means in practice',
      type: 'journalArticle',
    },
  ],
  '5550101': [
    {
      key: 'R3MH7YQS',
      author: 'Lindqvist & Tan',
      year: 2021,
      title: 'Sampling frames for multi-campus qualitative studies',
      type: 'journalArticle',
    },
    {
      key: 'D6GF2UXE',
      author: 'Barros',
      year: 2022,
      title: 'What saturation means in practice',
      type: 'journalArticle',
    },
    { key: 'P4ZC8JVA', author: 'Halvorsen', year: 2019, title: 'Coding interview transcripts', type: 'thesis' },
  ],
  '5550202': [
    {
      key: 'W8LK5ETN',
      author: 'Mwangi',
      year: 2024,
      title: 'Reading qualitative papers aloud',
      type: 'journalArticle',
    },
  ],
  '5550303': [
    { key: 'B2VH6PQC', author: 'Halvorsen', year: 2017, title: 'Early notes on interview coding', type: 'thesis' },
    { key: 'F7LN4DXG', author: 'Ito', year: 2018, title: 'A first pass at thematic maps', type: 'thesis' },
  ],
};

export const SELECTOR_SUGGESTIONS: readonly string[] = ['mine', 'Reading', 'thesis', 'Thesis Group', '9999'];

export const SAFETY_ITEMS: readonly DemoItem[] = [
  { key: 'K7QX2M4R', title: 'Purposive sampling in small-population research', status: 'live' },
  { key: 'R3MH7YQS', title: 'Sampling frames for multi-campus qualitative studies', status: 'live' },
  { key: 'D6GF2UXE', title: 'What saturation means in practice', status: 'live' },
];
