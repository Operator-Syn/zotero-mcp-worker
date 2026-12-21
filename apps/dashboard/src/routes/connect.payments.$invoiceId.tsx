import { createFileRoute } from '@tanstack/react-router';
import { ReceiptPage } from '~/components/ReceiptPage';
import { PRODUCT_NAME } from '~/content/site';
import { createConnectApi } from '~/lib/api';
import { ORIGINS, signInUrl } from '~/lib/origins';

const api = createConnectApi(ORIGINS.mcp);
const signInHref = signInUrl(ORIGINS);

export const Route = createFileRoute('/connect/payments/$invoiceId')({
  head: () => ({ meta: [{ title: `Receipt | ${PRODUCT_NAME}` }] }),
  component: Receipt,
});

function Receipt() {
  const { invoiceId } = Route.useParams();
  return <ReceiptPage api={api} invoiceId={invoiceId} signInHref={signInHref} />;
}
