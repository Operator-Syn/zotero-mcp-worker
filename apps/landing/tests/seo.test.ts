import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PRODUCT_HOST } from '~/content/site';
import { absoluteUrl, pageHead, SHARE_IMAGE, shareMeta } from '~/lib/seo';

const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const routes = readdirSync(here('../src/routes')).filter((name) => name !== '__root.tsx' && name.endsWith('.tsx'));
const content = (list: ReadonlyArray<Record<string, string>>, key: 'name' | 'property', value: string) =>
  list.find((entry) => entry[key] === value)?.content;

describe('the share picture', () => {
  const png = readFileSync(here('../public/og.png'));

  it('is a PNG of exactly the size the head declares, which is the size chat and social sites accept', () => {
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.readUInt32BE(16)).toBe(SHARE_IMAGE.width);
    expect(png.readUInt32BE(20)).toBe(SHARE_IMAGE.height);
    expect([SHARE_IMAGE.width, SHARE_IMAGE.height]).toEqual([1200, 630]);
  });

  it('is small enough for the crawlers that give up on a large file (under 600 KB)', () => {
    expect(statSync(here('../public/og.png')).size).toBeLessThan(600 * 1024);
  });
});

describe('what the root sets for every page', () => {
  const meta = shareMeta();

  it('points the image at an absolute https address on the product host, because a crawler has no base to resolve from', () => {
    const image = content(meta, 'property', 'og:image');
    expect(image).toBe(`https://${PRODUCT_HOST}/og.png`);
    expect(content(meta, 'name', 'twitter:image')).toBe(image);
  });

  it('declares the large-image card and the picture size, so no site has to download it to lay the card out', () => {
    expect(content(meta, 'name', 'twitter:card')).toBe('summary_large_image');
    expect(content(meta, 'property', 'og:image:width')).toBe('1200');
    expect(content(meta, 'property', 'og:image:height')).toBe('630');
    expect(content(meta, 'property', 'og:image:alt')).toBe(SHARE_IMAGE.alt);
  });
});

describe('what each page sets for itself', () => {
  const head = pageHead('/privacy', { title: 'T', description: 'D' });

  it('gives the title, description and address to the page, the card and the search result alike', () => {
    expect(head.meta[0]).toEqual({ title: 'T' });
    for (const [key, value] of [
      ['og:title', 'T'],
      ['og:description', 'D'],
    ] as const)
      expect(content(head.meta, 'property', key)).toBe(value);
    expect(content(head.meta, 'name', 'twitter:title')).toBe('T');
    expect(content(head.meta, 'name', 'twitter:description')).toBe('D');
    expect(content(head.meta, 'name', 'description')).toBe('D');
  });

  it('names the page by its own absolute address, in og:url and the canonical link alike', () => {
    expect(content(head.meta, 'property', 'og:url')).toBe(absoluteUrl('/privacy'));
    expect(head.links).toEqual([{ rel: 'canonical', href: `https://${PRODUCT_HOST}/privacy` }]);
  });

  it('is set by every route, each under its own path, so a new page cannot inherit the homepage address', () => {
    expect(routes.sort()).toEqual(['index.tsx', 'privacy.tsx', 'terms.tsx']);
    for (const file of routes) {
      const source = readFileSync(here(`../src/routes/${file}`), 'utf8');
      const path = source.match(/createFileRoute\('([^']+)'\)/)?.[1];
      expect(path, file).toBeDefined();
      expect(source, file).toContain(`pageHead('${path}'`);
    }
  });
});

describe('the root route', () => {
  it('spreads the shared tags and no longer carries a title, description or address of its own', () => {
    const root = readFileSync(here('../src/routes/__root.tsx'), 'utf8');
    expect(root).toContain('...shareMeta()');
    expect(root).not.toMatch(/og:title|og:url|name: 'description'|\{ title:/);
  });
});
