import { createFileRoute } from '@tanstack/react-router';
import { TermsOfService } from '~/components/TermsOfService';
import { PRODUCT_NAME } from '~/content/site';

export const Route = createFileRoute('/terms')({
  head: () => ({ meta: [{ title: `Terms of service · ${PRODUCT_NAME}` }] }),
  component: TermsOfService,
});
