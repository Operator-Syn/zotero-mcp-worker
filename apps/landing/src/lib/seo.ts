import { PRODUCT_HOST, PRODUCT_NAME } from '~/content/site';

/** Where the site lives. A share card needs absolute URLs: a chat app fetches them from its own servers. */
export const SITE_URL = `https://${PRODUCT_HOST}`;

/** The share picture, drawn from `scripts/og-image.html`. 1200 x 630 is the size every chat and social site accepts. */
export const SHARE_IMAGE = {
  path: '/og.png',
  width: 1200,
  height: 630,
  alt: `${PRODUCT_NAME}: give your advisor the source before they ask. Your Zotero library, in your AI assistant.`,
} as const;

export function absoluteUrl(path: string): string {
  return `${SITE_URL}${path}`;
}

interface PageText {
  readonly title: string;
  readonly description: string;
}

/** What every page shares: the card type, the picture and the site name. The root route sets these once. */
export function shareMeta() {
  return [
    { property: 'og:type', content: 'website' },
    { property: 'og:site_name', content: PRODUCT_NAME },
    { property: 'og:image', content: absoluteUrl(SHARE_IMAGE.path) },
    { property: 'og:image:type', content: 'image/png' },
    { property: 'og:image:width', content: String(SHARE_IMAGE.width) },
    { property: 'og:image:height', content: String(SHARE_IMAGE.height) },
    { property: 'og:image:alt', content: SHARE_IMAGE.alt },
    { name: 'twitter:card', content: 'summary_large_image' },
    { name: 'twitter:image', content: absoluteUrl(SHARE_IMAGE.path) },
    { name: 'twitter:image:alt', content: SHARE_IMAGE.alt },
  ];
}

/** One page's own words and address. A later route's entry replaces the root's for the same name or property. */
export function pageHead(path: string, { title, description }: PageText) {
  return {
    meta: [
      { title },
      { name: 'description', content: description },
      { property: 'og:title', content: title },
      { property: 'og:description', content: description },
      { property: 'og:url', content: absoluteUrl(path) },
      { name: 'twitter:title', content: title },
      { name: 'twitter:description', content: description },
    ],
    links: [{ rel: 'canonical', href: absoluteUrl(path) }],
  };
}
