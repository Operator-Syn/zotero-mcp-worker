import { createFileRoute } from '@tanstack/react-router';
import { ReceiptPage } from '~/components/ReceiptPage';
import { createConnectApi } from '~/lib/api';
import { ORIGINS, signInUrl } from '~/lib/origins';

const api = createConnectApi(ORIGINS.mcp);
const signInHref = signInUrl(ORIGINS);

export const Route = createFileRoute('/connect/payments/$invoiceId')({
  // The owner wants no text in this tab at all, so a blank title is deliberate: a browser given one shows the URL
  // instead. It is a single space rather than an empty string because TanStack drops an empty title and the root's
  // `Connect your Zotero library | Eisora` then stands in its place — measured, not assumed.
  head: () => ({ meta: [{ title: ' ' }] }),
  component: Receipt,
});

function Receipt() {
  const { invoiceId } = Route.useParams();
  return <ReceiptPage api={api} invoiceId={invoiceId} signInHref={signInHref} />;
}
