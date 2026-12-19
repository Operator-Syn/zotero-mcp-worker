/// <reference types="vite/client" />
import { createRootRoute, HeadContent, Scripts } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { PRODUCT_NAME } from '~/content/site';
import appCss from '~/styles/app.css?url';

const TITLE = `${PRODUCT_NAME}: give your advisor the source before they ask`;
const DESCRIPTION =
  'Connect your Zotero library to your AI assistant. It finds the paper, reads the record and builds the citation. Not open yet: join the interest list.';

/** A red caret, the proofreader's "insert here", as the tab icon. */
const FAVICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 44 44'%3E%3Crect width='44' height='44' rx='9' fill='%23f8f5ec'/%3E%3Cpath d='M7 35 L20 13 L33 35 M32 7 v12 M26 13 h12' fill='none' stroke='%23bf352b' stroke-width='4.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E";

const NO_SCRIPT_CSS =
  '[data-reveal]{opacity:1;translate:none}[data-draw] path,[data-draw] ellipse,[data-draw] line,[data-draw] polyline{stroke-dashoffset:0}';

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: TITLE },
      { name: 'description', content: DESCRIPTION },
      { name: 'theme-color', content: '#d8d1bd' },
      { property: 'og:title', content: TITLE },
      { property: 'og:description', content: DESCRIPTION },
      { property: 'og:type', content: 'website' },
      { property: 'og:site_name', content: PRODUCT_NAME },
    ],
    links: [
      { rel: 'stylesheet', href: appCss },
      { rel: 'icon', type: 'image/svg+xml', href: FAVICON },
    ],
  }),
  shellComponent: RootDocument,
});

function RootDocument({ children }: { readonly children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
        {/* Reveal and draw start hidden; with script off nothing would ever show them, so lift that here. */}
        <noscript>
          <style>{NO_SCRIPT_CSS}</style>
        </noscript>
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}
