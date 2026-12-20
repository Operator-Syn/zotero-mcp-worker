import { createFileRoute } from '@tanstack/react-router';
import { LandingPage } from '~/components/LandingPage';
import { SITE_DESCRIPTION, SITE_TITLE } from '~/content/site';
import { pageHead } from '~/lib/seo';

export const Route = createFileRoute('/')({
  head: () => pageHead('/', { title: SITE_TITLE, description: SITE_DESCRIPTION }),
  component: LandingPage,
});
