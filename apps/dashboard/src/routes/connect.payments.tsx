import { createFileRoute, Outlet } from '@tanstack/react-router';

/**
 * The layout for everything under `/connect/payments`: the statement is its index route and the receipt is
 * `$invoiceId`. A parent with no outlet leaves its child nowhere to mount, so the child would match, set its title and
 * render the parent's page. `tests/jsdom/paymentsRoute.test.tsx` holds it.
 */
export const Route = createFileRoute('/connect/payments')({
  component: Outlet,
});
