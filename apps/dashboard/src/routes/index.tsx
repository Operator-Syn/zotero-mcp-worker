import { createFileRoute } from '@tanstack/react-router';
import { ConnectPage } from '~/components/ConnectPage';
import { createConnectApi } from '~/lib/api';
import { ORIGINS, signInUrl } from '~/lib/origins';

const api = createConnectApi(ORIGINS.mcp);
const signInHref = signInUrl(ORIGINS);

export const Route = createFileRoute('/')({
  component: () => <ConnectPage api={api} signInHref={signInHref} />,
});
