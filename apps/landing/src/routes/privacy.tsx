import { createFileRoute } from '@tanstack/react-router';
import { PrivacyPolicy } from '~/components/PrivacyPolicy';
import { PRODUCT_NAME } from '~/content/site';
import { pageHead } from '~/lib/seo';

export const Route = createFileRoute('/privacy')({
  head: () =>
    pageHead('/privacy', {
      title: `Privacy policy · ${PRODUCT_NAME}`,
      description: `What ${PRODUCT_NAME} keeps about you, who else handles it, and how to have it deleted.`,
    }),
  component: PrivacyPolicy,
});
