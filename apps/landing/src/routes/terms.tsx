import { createFileRoute } from '@tanstack/react-router';
import { TermsOfService } from '~/components/TermsOfService';
import { PRODUCT_NAME } from '~/content/site';
import { pageHead } from '~/lib/seo';

export const Route = createFileRoute('/terms')({
  head: () =>
    pageHead('/terms', {
      title: `Terms of service · ${PRODUCT_NAME}`,
      description: `The rules for using ${PRODUCT_NAME}, in plain words.`,
    }),
  component: TermsOfService,
});
