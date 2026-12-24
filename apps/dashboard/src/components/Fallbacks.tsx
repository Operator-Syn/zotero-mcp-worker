import { Link } from '@tanstack/react-router';
import { Sheet } from './Sheet';

/** A page that is not here, in the page's own voice. */
export function NotFound() {
  return (
    <main className="mx-auto max-w-3xl px-5 py-24">
      <Sheet className="[--tilt:-1deg] px-8 pb-10 pt-10" tape={['top-left']}>
        <p className="font-pen text-[5rem] leading-[0.85] text-red-pen">where is this?</p>
        <h1 className="mt-4 font-serif text-3xl font-bold">There is no such page.</h1>
        <Link to="/" className="pen-button mt-8">
          Back to Connect
        </Link>
      </Sheet>
    </main>
  );
}

/** A render that failed. It says so, and offers the one useful move: a fresh document. */
export function ErrorView({
  error,
  reload = () => window.location.reload(),
}: {
  readonly error: unknown;
  readonly reload?: () => void;
}) {
  const message = error instanceof Error ? error.message : 'Unknown error';
  return (
    <main className="mx-auto max-w-3xl px-5 py-24">
      <Sheet className="[--tilt:0.8deg] px-8 pb-10 pt-10" tape={['top-right']}>
        <p className="font-pen text-[5rem] leading-[0.85] text-red-pen">that did not print</p>
        <h1 className="mt-4 font-serif text-3xl font-bold">Something broke while setting this page.</h1>
        <p className="mt-3 break-words font-code text-sm text-ink-soft">{message}</p>
        <button type="button" onClick={reload} className="pen-button mt-8">
          Try again
        </button>
      </Sheet>
    </main>
  );
}
