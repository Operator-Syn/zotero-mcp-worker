import { useEffect, useRef, useState } from 'react';
import { PRODUCT_NAME } from '~/content/site';
import type { ConnectApi } from '~/lib/api';
import { paymentDateLabel } from '~/lib/payments';

type DeleteStatus =
  | { readonly status: 'idle' }
  | { readonly status: 'confirming' }
  | { readonly status: 'working' }
  | { readonly status: 'failed'; readonly message: string };

/** The deletion date in the page's existing payment-statement date style. */
export function deletionDateLabel(scheduledFor: string): string {
  return paymentDateLabel(Date.parse(scheduledFor));
}

/** The sentence the signed-out page carries after a request succeeded: the date and how to come back. */
export function deletionScheduledNotice(scheduledFor: string): string {
  return `Your account is scheduled for deletion on ${deletionDateLabel(scheduledFor)}. You are signed out on every device and browser. Sign in with Google within 7 days and choose Cancel deletion to keep your account.`;
}

export interface AccountDeletionProps {
  readonly api: ConnectApi;
  /** The request succeeded and the server cleared the session; the page becomes signed out with this message. */
  readonly onScheduled: (message: string) => void;
  /** The session had already ended when the request was answered. */
  readonly onSignedOut: (message: string) => void;
}

/**
 * The signed-in `Delete account` control and its explicit confirmation (issue #324). Native buttons in a fieldset,
 * no drawer and no inline style; the explainer names the immediate sign-out and agent revocation, the 7-day purge,
 * what is kept anonymised and how signing in during the grace period cancels it.
 */
export function AccountDeletion({ api, onScheduled, onSignedOut }: AccountDeletionProps) {
  const [status, setStatus] = useState<DeleteStatus>({ status: 'idle' });
  const keepRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (status.status === 'confirming') keepRef.current?.focus();
  }, [status.status]);

  async function requestDeletion() {
    setStatus({ status: 'working' });
    const result = await api.requestDeletion();
    switch (result.kind) {
      case 'scheduled':
        setStatus({ status: 'idle' });
        onScheduled(deletionScheduledNotice(result.scheduledFor));
        return;
      case 'signed-out':
        setStatus({ status: 'idle' });
        onSignedOut(result.message);
        return;
      case 'failed':
        setStatus({ status: 'failed', message: result.message });
        return;
      case 'cancelled':
        setStatus({ status: 'idle' });
        return;
    }
  }

  if (status.status === 'idle') {
    return (
      <section aria-label="Delete account" className="mt-8 border-t-2 border-dashed border-ink/30 pt-5">
        <button
          type="button"
          onClick={() => setStatus({ status: 'confirming' })}
          className="delete-account-control -ml-1 min-h-11 px-1 text-[1rem] text-red-pen underline decoration-red-pen decoration-2 underline-offset-4 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-pen"
        >
          Delete account
        </button>
      </section>
    );
  }

  const working = status.status === 'working';
  return (
    <section aria-label="Delete account" className="mt-8 border-t-2 border-dashed border-ink/30 pt-5">
      <fieldset aria-labelledby="delete-account-title" className="delete-account-confirm m-0 border-0 p-0">
        <legend id="delete-account-title" className="p-0 font-serif text-[1.3rem] font-bold">
          Delete your account?
        </legend>
        <p className="mt-2 max-w-xl text-ink-soft">Deleting your {PRODUCT_NAME} account happens in two steps.</p>
        <ul className="mt-3 max-w-xl list-disc space-y-2 pl-5 text-[1rem] leading-relaxed text-ink-soft">
          <li>
            <strong>Right now:</strong> you are signed out on every device and browser, and every connected assistant or
            MCP agent loses its access at once.
          </li>
          <li>
            <strong>After 7 days:</strong> we delete your account and personal data, including your stored Zotero key,
            access tokens, usage counts, copies of files and records that identify you.
          </li>
          <li>
            <strong>Kept anonymously:</strong> donation records and a log of actions stay, with your email and name
            removed and the account replaced by a random placeholder.
          </li>
          <li>
            <strong>Changed your mind?</strong> Sign in with Google during the 7 days and choose Cancel deletion. Your
            old sessions and connected agents stay revoked even after you cancel.
          </li>
        </ul>
        {status.status === 'failed' && (
          <p role="alert" className="mt-3 text-red-pen">
            {status.message}
          </p>
        )}
        <div className="mt-5 flex flex-wrap items-center gap-6">
          <button type="button" onClick={requestDeletion} disabled={working} className="pen-button pen-button-small">
            {working ? 'Deleting…' : 'Delete my account'}
          </button>
          <button
            ref={keepRef}
            type="button"
            onClick={() => setStatus({ status: 'idle' })}
            disabled={working}
            className="delete-account-control font-serif text-[1rem] text-ink underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-blue-pen"
          >
            Keep my account
          </button>
        </div>
      </fieldset>
    </section>
  );
}
