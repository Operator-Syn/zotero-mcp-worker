import { createFileRoute } from '@tanstack/react-router';
import { PaymentsPage } from '~/components/PaymentsPage';
import { PRODUCT_NAME } from '~/content/site';
import { createConnectApi } from '~/lib/api';
import { ORIGINS, signInUrl } from '~/lib/origins';

const api = createConnectApi(ORIGINS.mcp);
const signInHref = signInUrl(ORIGINS);

export const Route = createFileRoute('/connect/payments/')({
  head: () => ({ meta: [{ title: `Your payments | ${PRODUCT_NAME}` }] }),
  component: () => <PaymentsPage api={api} signInHref={signInHref} />,
});
