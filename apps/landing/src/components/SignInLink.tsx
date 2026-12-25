import { SIGN_IN_URL } from '~/content/site';

interface SignInLinkProps {
  readonly variant: 'hero' | 'closing';
}

/** The pen line above the button. Both say what the button is and promise nothing it does not do. */
const LABEL = {
  hero: 'start with your Google account',
  closing: 'sign in with the account you already use',
} as const;

/**
 * The call to action: one link to the dashboard, which owns the Google sign-in and the page that follows it. The
 * landing page never builds an auth URL, so the sign-in's `return` allow-list stays in one place. The note under
 * the button says what is true today and no more: the service is open to anyone with a Google account and a
 * Zotero key, and a library connected now is readable by an assistant (production runs with `TENANCY_MODE=on`).
 */
export function SignInLink({ variant }: SignInLinkProps) {
  return (
    <div className="w-full">
      <p className="font-pen text-[1.75rem] leading-none text-ink-soft">{LABEL[variant]}</p>
      <div className="mt-4">
        <a href={SIGN_IN_URL} className="pen-button">
          Sign in with Google
        </a>
      </div>
      <p className="mt-5 max-w-[30rem] text-[0.95rem] leading-snug text-ink-soft">
        Open now. You can sign in, connect a library and add it to your assistant.
      </p>
    </div>
  );
}
