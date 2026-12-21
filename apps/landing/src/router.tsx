import { createRouter } from '@tanstack/react-router';
import { ErrorView, NotFound } from '~/components/Fallbacks';
import { currentCspNonce } from '~/lib/security';
import { routeTree } from './routeTree.gen';

export function getRouter() {
  // The Worker entry opened the nonce for this request; Start attaches the router's SSR state — and the inline
  // hydration scripts it emits — as soon as the router exists, so the nonce has to be on it now. In the browser
  // there is no scope, and the meta tag Start emits during SSR is what hydration reads instead.
  const nonce = currentCspNonce();
  return createRouter({
    routeTree,
    scrollRestoration: true,
    defaultPreload: 'intent',
    defaultErrorComponent: ({ error }) => <ErrorView error={error} />,
    defaultNotFoundComponent: () => <NotFound />,
    ...(nonce === undefined ? {} : { ssr: { nonce } }),
  });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
