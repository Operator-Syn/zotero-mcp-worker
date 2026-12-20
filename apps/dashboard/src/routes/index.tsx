import { createFileRoute } from '@tanstack/react-router';
import { ConnectPage } from '~/components/ConnectPage';
import { createConnectApi } from '~/lib/api';
import { mcpEndpoint, ORIGINS, signInUrl } from '~/lib/origins';

const api = createConnectApi(ORIGINS.mcp);
const signInHref = signInUrl(ORIGINS);
const mcpAddress = mcpEndpoint(ORIGINS);

export const Route = createFileRoute('/')({
  component: () => <ConnectPage api={api} signInHref={signInHref} mcpAddress={mcpAddress} />,
});
