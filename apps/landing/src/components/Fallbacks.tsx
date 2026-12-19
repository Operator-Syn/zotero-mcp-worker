import { Link } from '@tanstack/react-router';
import { Sheet } from './Sheet';

/** A page that is not here, in the page's own voice. */
export function NotFound() {
  return (
    <main className="mx-auto max-w-3xl px-5 py-24">
      <Sheet tilt={-1} tape={['top-left']} className="px-8 pb-10 pt-10">
        <p className="font-pen text-[5rem] leading-[0.85] text-red-pen">where is this?</p>
        <h1 className="mt-4 font-serif text-3xl font-bold">There is no such page.</h1>
        <p className="mt-3 text-ink-soft">The reviewer looked for it and found nothing there.</p>
        <Link to="/" className="pen-button mt-8">
          Back to the draft
        </Link>
      </Sheet>
    </main>
  );
}

/** A render that failed. It says so, and offers the one useful move. */
export function ErrorView({ error }: { readonly error: unknown }) {
  const message = error instanceof Error ? error.message : 'Unknown error';
  return (
    <main className="mx-auto max-w-3xl px-5 py-24">
      <Sheet tilt={0.8} tape={['top-right']} className="px-8 pb-10 pt-10">
        <p className="font-pen text-[5rem] leading-[0.85] text-red-pen">that did not print</p>
        <h1 className="mt-4 font-serif text-3xl font-bold">Something broke while setting this page.</h1>
        <p className="mt-3 break-words font-code text-sm text-ink-soft">{message}</p>
        <Link to="/" className="pen-button mt-8">
          Try the draft again
        </Link>
      </Sheet>
    </main>
  );
}
