import { createFileRoute } from '@tanstack/react-router';
import { PrivacyPolicy } from '~/components/PrivacyPolicy';
import { PRODUCT_NAME } from '~/content/site';

export const Route = createFileRoute('/privacy')({
  head: () => ({ meta: [{ title: `Privacy policy · ${PRODUCT_NAME}` }] }),
  component: PrivacyPolicy,
});
