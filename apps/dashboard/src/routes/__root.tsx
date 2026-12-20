/// <reference types="vite/client" />
import { createRootRoute, HeadContent, Scripts } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { PRODUCT_NAME } from '~/content/site';
import { NO_SCRIPT_CSS } from '~/lib/noScript';
import appCss from '~/styles/app.css?url';

const TITLE = `Connect your Zotero library · ${PRODUCT_NAME}`;

/** The same red caret as the landing page, as the tab icon. */
const FAVICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 44 44'%3E%3Crect width='44' height='44' rx='9' fill='%23f8f5ec'/%3E%3Cpath d='M7 35 L20 13 L33 35 M32 7 v12 M26 13 h12' fill='none' stroke='%23bf352b' stroke-width='4.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: TITLE },
      // A signed-in tool, not a page to be found.
      { name: 'robots', content: 'noindex' },
      { name: 'theme-color', content: '#d8d1bd' },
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
        {/* The page reads the session with a script; with script off its "checking" line would never resolve. */}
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
