import { createRouter } from '@tanstack/react-router';
import { ErrorView, NotFound } from '~/components/Fallbacks';
import { installPreloadRecovery } from '~/lib/preloadRecovery';
import { currentCspNonce } from '~/lib/security';
import { routeTree } from './routeTree.gen';

if (typeof window !== 'undefined') {
  installPreloadRecovery(
    window,
    {
      get: () => window.name,
      set: (value) => {
        window.name = value;
      },
    },
    () => window.location.reload(),
  );
}

export function getRouter() {
  // The Worker entry opened the nonce for this request; Start stamps it on the inline hydration scripts only if it is
  // present when the router is created. In the browser there is no scope, and the meta tag Start emits during SSR is
  // what hydration reads instead.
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
