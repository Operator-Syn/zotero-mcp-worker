import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { FILE_COPY_DAYS, LANDING_URL, PRODUCT_NAME, ZOTERO_KEYS_URL } from '~/content/site';
import type { Account, ConnectApi, StateResult, WriteScopeWarning } from '~/lib/api';
import { describeGrants, libraryAccess, libraryKind, libraryName } from '~/lib/permissions';
import { AccessTokens } from './AccessTokens';
import { AccountDeletion, deletionDateLabel } from './AccountDeletion';
import { Cabinet } from './Cabinet';
import { Colophon } from './Colophon';
import { DonateFab } from './DonateFab';
import { Drawer } from './Drawer';
import { Masthead } from './Masthead';
import { DashMark, SquiggleMark, TickMark } from './marks';
import { NextSteps } from './NextSteps';
import { Sheet } from './Sheet';
import { UsagePanel } from './UsagePanel';

type FormStatus =
  | { readonly status: 'idle' }
  | { readonly status: 'submitting' }
  | { readonly status: 'refused'; readonly message: string }
  | { readonly status: 'failed'; readonly message: string };

type SignOutStatus =
  | { readonly status: 'idle' }
  | { readonly status: 'working' }
  | { readonly status: 'failed'; readonly message: string };

type DisconnectStatus =
  | { readonly status: 'idle' }
  | { readonly status: 'confirming' }
  | { readonly status: 'working' }
  | { readonly status: 'failed'; readonly message: string };

type CancelStatus =
  | { readonly status: 'idle' }
  | { readonly status: 'working' }
  | { readonly status: 'failed'; readonly message: string };

/** The page is in exactly one of these. Nothing else is shown, and nothing is shown that the server did not say. */
type View =
  | { readonly phase: 'checking' }
  | { readonly phase: 'unavailable'; readonly message: string }
  | { readonly phase: 'signed-out'; readonly message: string | null }
  | { readonly phase: 'no-key'; readonly form: FormStatus; readonly email: string | null }
  | { readonly phase: 'suspended'; readonly reason: string; readonly email: string | null }
  | {
      readonly phase: 'pending';
      readonly email: string | null;
      readonly requestedAt: string;
      readonly scheduledFor: string;
      readonly cancel: CancelStatus;
    }
  | { readonly phase: 'connected'; readonly account: Account; readonly disconnect: DisconnectStatus };

const IDLE_FORM: FormStatus = { status: 'idle' };
const IDLE_DISCONNECT: DisconnectStatus = { status: 'idle' };
const IDLE_SIGN_OUT: SignOutStatus = { status: 'idle' };
const IDLE_CANCEL: CancelStatus = { status: 'idle' };

const SIGNED_OUT_NOTICE = 'You are signed out.';
/** Only said to a person who had a key stored: telling anyone else it is "still stored" would be a claim about nothing. */
const SIGNED_OUT_KEY_NOTICE = 'You are signed out. Your Zotero key is still stored; sign in again to see or remove it.';

const REMOVED_NOTICE = 'Your key was removed from Eisora. It remains valid at zotero.org until you delete it there.';

function viewFor(result: StateResult): View {
  switch (result.kind) {
    case 'signed-out':
      return { phase: 'signed-out', message: null };
    case 'no-key':
      return { phase: 'no-key', form: IDLE_FORM, email: result.email };
    case 'connected':
      return { phase: 'connected', account: result.account, disconnect: IDLE_DISCONNECT };
    case 'suspended':
      return { phase: 'suspended', reason: result.reason, email: result.email };
    case 'pending':
      return {
        phase: 'pending',
        email: result.email,
        requestedAt: result.requestedAt,
        scheduledFor: result.scheduledFor,
        cancel: IDLE_CANCEL,
      };
    case 'failed':
      return { phase: 'unavailable', message: result.message };
  }
}

interface ConnectPageProps {
  readonly api: ConnectApi;
  /** Where "Sign in with Google" goes. */
  readonly signInHref: string;
  /** The MCP address a connected person gives their assistant. */
  readonly mcpAddress: string;
}

/**
 * The Connect page: sign in, paste a Zotero key, see what it reaches, disconnect.
 *
 * Who is signed in is learned in the browser, from `GET /connect/state` on the MCP origin, because the session cookie
 * belongs to that origin family and this Worker holds nothing. The server render and the hydrating render are both
 * "checking", so they agree; the form is never in the server's HTML, which is also what keeps a key from ever being
 * submitted by a browser that has not run this script (an unhandled form would put it in a URL).
 */
export function ConnectPage({ api, signInHref, mcpAddress }: ConnectPageProps) {
  const [view, setView] = useState<View>({ phase: 'checking' });
  const [notice, setNotice] = useState<string | null>(null);
  const [signOut, setSignOut] = useState<SignOutStatus>(IDLE_SIGN_OUT);

  useEffect(() => {
    let current = true;
    void api.state().then((result) => {
      if (current) setView(viewFor(result));
    });
    return () => {
      current = false;
    };
  }, [api]);

  async function retry() {
    setView({ phase: 'checking' });
    setView(viewFor(await api.state()));
  }

  async function submitKey(key: string) {
    setNotice(null);
    // The address survives every step of a submit: the person is signed in throughout,
    // and a refusal is exactly when looking at the wrong account matters.
    setView({ phase: 'no-key', form: { status: 'submitting' }, email: view.phase === 'no-key' ? view.email : null });
    const result = await api.submitKey(key);
    switch (result.kind) {
      case 'refused':
        setView({
          phase: 'no-key',
          form: { status: 'refused', message: result.message },
          email: view.phase === 'no-key' ? view.email : null,
        });
        return;
      case 'failed':
        // The address survives a refused key: the person is still signed in, and this
        // is exactly the moment they may be looking at the wrong account.
        setView({
          phase: 'no-key',
          form: { status: 'failed', message: result.message },
          email: view.phase === 'no-key' ? view.email : null,
        });
        return;
      case 'signed-out':
        setView({ phase: 'signed-out', message: result.message });
        return;
      case 'connected': {
        // The submit answer carries permissions but no libraries; the state route is the one that lists them.
        const state = await api.state();
        if (state.kind === 'connected') {
          setView(viewFor(state));
          return;
        }
        setView({
          phase: 'connected',
          account: {
            // No name on this path: the submit answer carries the key's verdict and
            // not the account, and the state call that would have supplied the
            // address did not come back connected. A blank line beats a wrong one.
            email: null,
            zoteroUserId: result.zoteroUserId,
            permissions: result.permissions,
            libraries: null,
            error: state.kind === 'failed' ? state.message : null,
          },
          disconnect: IDLE_DISCONNECT,
        });
      }
    }
  }

  function setDisconnect(disconnect: DisconnectStatus) {
    setView((previous) => (previous.phase === 'connected' ? { ...previous, disconnect } : previous));
  }

  async function disconnect() {
    setDisconnect({ status: 'working' });
    const result = await api.disconnect();
    switch (result.kind) {
      case 'failed':
        setDisconnect({ status: 'failed', message: result.message });
        return;
      case 'signed-out':
        setView({ phase: 'signed-out', message: result.message });
        return;
      case 'disconnected':
        // Ask again rather than assume: the server decides what the person is now, signed in without a key or not.
        setNotice(REMOVED_NOTICE);
        setView(viewFor(await api.state()));
    }
  }

  async function signOutNow() {
    setSignOut({ status: 'working' });
    const result = await api.signOut();
    if (result.kind === 'failed') {
      setSignOut({ status: 'failed', message: result.message });
      return;
    }
    setSignOut(IDLE_SIGN_OUT);
    setNotice(view.phase === 'connected' ? SIGNED_OUT_KEY_NOTICE : SIGNED_OUT_NOTICE);
    setView({ phase: 'signed-out', message: null });
  }

  /** A deletion request succeeded; the server ended every session, so the page is signed out with the date. */
  function deletionScheduled(message: string) {
    setSignOut(IDLE_SIGN_OUT);
    setNotice(message);
    setView({ phase: 'signed-out', message: null });
  }

  async function cancelDeletion() {
    if (view.phase !== 'pending') return;
    setView({ ...view, cancel: { status: 'working' } });
    const result = await api.cancelDeletion();
    switch (result.kind) {
      case 'failed':
        setView((previous) =>
          previous.phase === 'pending'
            ? { ...previous, cancel: { status: 'failed', message: result.message } }
            : previous,
        );
        return;
      case 'signed-out':
        setView({ phase: 'signed-out', message: result.message });
        return;
      case 'cancelled':
        setNotice('Your account deletion was cancelled.');
        setView(viewFor(await api.state()));
        return;
      case 'scheduled':
        return;
    }
  }

  // Whose account this page is showing, on every phase that has one. The signed-out
  // phase deliberately has none: nobody is signed in, so there is nothing to name.
  // Every phase that has an account names it. Signed-out does not, because nobody is.
  const signedInAs =
    view.phase === 'connected'
      ? view.account.email
      : view.phase === 'suspended' || view.phase === 'no-key' || view.phase === 'pending'
        ? view.email
        : null;

  return (
    <div className="flex min-h-dvh flex-col">
      <Masthead email={signedInAs} />
      <main className="mx-auto w-full max-w-[44rem] flex-1 px-5 py-14 lg:py-20">
        <Sheet className="[--tilt:-0.5deg] px-6 pb-10 pt-10 sm:px-10" tape={['top-left', 'bottom-right']}>
          {/* A new phase is a new element, so each one arrives with the same short rise. */}
          <div key={view.phase} className="animate-rise" aria-busy={view.phase === 'checking'}>
            {notice !== null && view.phase !== 'checking' && (
              <p role="status" className="mb-6 border-l-4 border-blue-pen pl-4 text-ink">
                {notice}
              </p>
            )}
            {view.phase === 'checking' && <Checking signInHref={signInHref} />}
            {view.phase === 'unavailable' && <Unavailable message={view.message} onRetry={retry} />}
            {view.phase === 'signed-out' && <SignedOut message={view.message} signInHref={signInHref} />}
            {view.phase === 'no-key' && <NoKey form={view.form} onSubmit={submitKey} />}
            {view.phase === 'suspended' && <Suspended reason={view.reason} />}
            {view.phase === 'pending' && (
              <PendingDeletion
                scheduledFor={view.scheduledFor}
                cancel={view.cancel}
                signOut={signOut}
                onCancel={cancelDeletion}
                onSignOut={signOutNow}
              />
            )}
            {view.phase === 'connected' && (
              <Connected
                account={view.account}
                api={api}
                mcpAddress={mcpAddress}
                disconnect={view.disconnect}
                onAsk={() => setDisconnect({ status: 'confirming' })}
                onCancel={() => setDisconnect(IDLE_DISCONNECT)}
                onConfirm={disconnect}
                onDeletionScheduled={deletionScheduled}
                onSignedOut={(message) => setView({ phase: 'signed-out', message })}
                signOut={signOut}
                onSignOut={signOutNow}
              />
            )}
            {/* Connected renders its own, in the row beside Disconnect; the phases with no
                disconnect control keep it here, alone, where a row of one is just a line. */}
            {(view.phase === 'no-key' || view.phase === 'suspended') && (
              <>
                <div className="mt-8">
                  <SignOut status={signOut} onSignOut={signOutNow} />
                </div>
                <AccountDeletion
                  api={api}
                  onScheduled={deletionScheduled}
                  onSignedOut={(message) => setView({ phase: 'signed-out', message })}
                />
              </>
            )}
          </div>
        </Sheet>
      </main>
      {/* Pinned to the bottom of the viewport when the page is short, and below the
          content when it is not: mt-auto in a column that is at least one screen tall. */}
      <div className="mt-auto">
        <Colophon />
      </div>
    </div>
  );
}

function Heading({ children }: { readonly children: ReactNode }) {
  return (
    <>
      <h1 className="font-serif text-[clamp(1.9rem,4.4vw,2.9rem)] font-bold leading-[1.05] tracking-tight">
        {children}
      </h1>
      <SquiggleMark className="mt-3 h-4 w-44 text-red-pen" />
    </>
  );
}

/** Leaving. It sits beside "Disconnect Zotero key", which deletes the key; this one keeps it and ends the session. */
function SignOut({ status, onSignOut }: { readonly status: SignOutStatus; readonly onSignOut: () => void }) {
  const working = status.status === 'working';
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
      <button
        type="button"
        disabled={working}
        onClick={onSignOut}
        className="-ml-1 min-h-11 px-1 text-[1rem] text-ink-soft underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-pen disabled:opacity-60"
      >
        {working ? 'Signing out…' : 'Sign out'}
      </button>
      {status.status === 'failed' && (
        <p role="alert" className="text-[1rem] text-red-pen">
          {status.message}
        </p>
      )}
    </div>
  );
}

function SignInLink({ href }: { readonly href: string }) {
  return (
    <a href={href} className="pen-button mt-8 no-underline">
      Sign in with Google
    </a>
  );
}

function Checking({ signInHref }: { readonly signInHref: string }) {
  return (
    <>
      <Heading>Connect your Zotero library</Heading>
      <p role="status" data-needs-script className="mt-6 text-[1.1rem] text-ink-soft">
        Checking whether you are signed in…
      </p>
      <noscript>
        <p className="mt-6 text-[1.1rem] text-ink-soft">
          This page reads your session with a script, so it needs JavaScript to show your connection. You can still{' '}
          <a href={signInHref} className="underline decoration-blue-pen decoration-2 underline-offset-4">
            sign in with Google
          </a>
          ; pasting a key needs script too.
        </p>
      </noscript>
    </>
  );
}

/** A paused account. The server's sentence is the whole message: no key form, no meter, nothing that needs a working key. */
function Suspended({ reason }: { readonly reason: string }) {
  return (
    <>
      <Heading>Your access is paused</Heading>
      <p role="status" className="mt-6 max-w-xl text-[1.1rem] text-ink-soft">
        {reason}
      </p>
    </>
  );
}

function Unavailable({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <>
      <Heading>Connect your Zotero library</Heading>
      <p role="alert" className="mt-6 text-[1.1rem] text-red-pen">
        {message}
      </p>
      <button type="button" onClick={onRetry} className="pen-button pen-button-blue pen-button-small mt-6">
        Try again
      </button>
    </>
  );
}

function SignedOut({ message, signInHref }: { readonly message: string | null; readonly signInHref: string }) {
  return (
    <>
      <Heading>Connect your Zotero library</Heading>
      {message !== null && (
        <p role="alert" className="mt-6 text-[1.1rem] text-red-pen">
          {message}
        </p>
      )}
      <p className="mt-6 max-w-xl text-[1.1rem] text-ink-soft">
        Sign in with Google, then give {PRODUCT_NAME} a Zotero API key, and your AI assistant can read the libraries
        that key reaches.
      </p>
      <SignInLink href={signInHref} />
    </>
  );
}

/**
 * What is stored, before the field that stores it. Plain text in the document, not a tooltip or a disclosure: a person
 * who scrolls past and pastes has read it. Every claim is the privacy policy's, and the number comes from the one
 * constant that the policy's own copy is written from.
 */
function Telling() {
  return (
    <section aria-labelledby="telling-heading" className="mt-8 max-w-xl">
      <h2 id="telling-heading" className="font-serif text-[1.2rem] font-bold">
        What {PRODUCT_NAME} stores
      </h2>
      <ul className="mt-3 list-disc space-y-2 pl-5 text-[1rem] leading-relaxed text-ink-soft">
        <li>
          Your Zotero API key, encrypted. {PRODUCT_NAME} reads your library through it and never shows it back to you.
        </li>
        <li>The permissions the key carries, so the page can tell you what it reaches.</li>
        <li>Your email address, from Google sign-in, to identify the account to you.</li>
        <li>
          Copies of files {PRODUCT_NAME} makes while reading a page, deleted {FILE_COPY_DAYS} days after they are made —
          including after you disconnect.
        </li>
      </ul>
      <p className="mt-3 text-[1rem] leading-relaxed text-ink-soft">
        The{' '}
        <a
          href={`${LANDING_URL}privacy`}
          target="_blank"
          rel="noreferrer noopener"
          className="underline decoration-blue-pen decoration-2 underline-offset-4"
        >
          privacy policy
        </a>{' '}
        has the full detail, including how to have your data deleted.
      </p>
    </section>
  );
}

function NoKey({ form, onSubmit }: { readonly form: FormStatus; readonly onSubmit: (key: string) => void }) {
  const busy = form.status === 'submitting';
  const message = form.status === 'refused' || form.status === 'failed' ? form.message : null;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    // Always: a form that navigates would put the key in the address bar. The key is read once, from the field, and
    // handed to `onSubmit`; it is never copied into state, storage or a URL.
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem('key');
    if (!(field instanceof HTMLInputElement)) return;
    const key = field.value.trim();
    if (key === '') return;
    onSubmit(key);
  }

  return (
    <>
      <Heading>Give Eisora a Zotero key</Heading>
      <p className="mt-6 max-w-xl text-[1.1rem] text-ink-soft">
        Signed in. Paste a Zotero API key and {PRODUCT_NAME} will check it with Zotero and show you the libraries it
        reaches.
      </p>
      <Telling />
      <form method="post" onSubmit={handleSubmit} className="mt-8 max-w-xl">
        <label htmlFor="zotero-key" className="font-pen text-[2rem] leading-none text-blue-pen">
          Zotero API key
        </label>
        <input
          id="zotero-key"
          name="key"
          type="password"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          required
          readOnly={busy}
          aria-invalid={message !== null}
          aria-describedby={message === null ? 'key-help' : 'key-help key-error'}
          className="mt-2 block w-full border-0 border-b-2 border-ink bg-transparent px-1 py-2 font-code text-[1.05rem] text-ink focus:outline-none focus-visible:border-blue-pen"
        />
        <p id="key-help" className="mt-3 text-[0.95rem] leading-relaxed text-ink-soft">
          Create one at{' '}
          <a
            href={ZOTERO_KEYS_URL}
            target="_blank"
            rel="noreferrer noopener"
            className="underline decoration-blue-pen decoration-2 underline-offset-4"
          >
            zotero.org/settings/keys
          </a>
          . A read-only key is enough. The key is stored encrypted.
        </p>
        {message !== null && (
          <p id="key-error" role="alert" className="mt-4 text-[1.05rem] text-red-pen">
            {message}
          </p>
        )}
        <button type="submit" disabled={busy} className="pen-button mt-8">
          {busy ? 'Checking with Zotero…' : 'Connect this key'}
        </button>
      </form>
    </>
  );
}

interface ConnectedProps {
  readonly api: ConnectApi;
  readonly account: Account;
  readonly mcpAddress: string;
  readonly disconnect: DisconnectStatus;
  readonly onAsk: () => void;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  /** The session ended inside a panel: the page goes to its signed-out state and says what the server said. */
  readonly onSignedOut: (message: string) => void;
  /** A deletion request succeeded: every session ended and the page becomes signed out with the date. */
  readonly onDeletionScheduled: (message: string) => void;
  /** Leaving the session, held here so it shares a row with disconnecting instead of a line of its own. */
  readonly signOut: SignOutStatus;
  readonly onSignOut: () => void;
}

function Connected({
  api,
  account,
  mcpAddress,
  disconnect,
  onAsk,
  onCancel,
  onConfirm,
  onDeletionScheduled,
  onSignedOut,
  signOut,
  onSignOut,
}: ConnectedProps) {
  const working = disconnect.status === 'working';
  const ready = account.permissions !== null && account.error === null;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <Heading>{account.permissions === null ? 'A Zotero key is stored' : 'Your Zotero key is connected'}</Heading>
        {ready && <p className="stamp animate-stamp text-[0.8rem] text-blue-pen">Connected</p>}
      </div>
      <p className="mt-2 text-[0.95rem] text-ink-soft">Zotero user ID {account.zoteroUserId}</p>

      {account.error !== null && (
        <p role="alert" className="mt-6 text-[1.05rem] text-red-pen">
          {account.error}
        </p>
      )}

      {account.permissions?.canWrite === true && account.permissions.warning !== undefined && (
        <WriteScopeNotice warning={account.permissions.warning} />
      )}

      <div className="mt-6">
        {ready && account.libraries !== null && <Cabinet />}

        {ready && <UsagePanel api={api} />}

        {/* The entrance to a donation (issue #156): a floating button, portalled into the body. Rendered wherever the
            meter is, and not gated by the cabinet's conditions. */}
        {ready && <DonateFab api={api} />}

        {ready && <AccessTokens api={api} address={mcpAddress} onSignedOut={onSignedOut} />}

        {ready && <NextSteps address={mcpAddress} />}

        {account.permissions !== null && (
          <Drawer
            id="grants"
            title="what this key may do"
            summary={account.permissions.canWrite ? 'Read and make changes' : 'Read only'}
            label="key"
            tag={account.permissions.canWrite ? 'write' : 'read'}
            folders={describeGrants(account.permissions).filter((grant) => grant.allowed).length}
          >
            <section aria-labelledby="grants-title">
              <ul className="space-y-2">
                {describeGrants(account.permissions).map((grant) => (
                  <li key={grant.label} className="flex items-center gap-3">
                    {grant.allowed ? (
                      <TickMark className="size-6 shrink-0 text-blue-pen" />
                    ) : (
                      <DashMark className="size-6 shrink-0 text-ink-soft" />
                    )}
                    <span className={grant.allowed ? 'text-ink' : 'text-ink-soft'}>
                      {grant.label}
                      <span className="sr-only">{grant.allowed ? ': allowed' : ': not allowed'}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          </Drawer>
        )}

        {account.libraries !== null && (
          <Drawer
            id="libraries"
            title="libraries it reaches"
            label="libraries"
            tag={String(account.libraries.length)}
            folders={account.libraries.length}
            summary={
              account.libraries.length === 0
                ? 'None reachable'
                : `${account.libraries.length} ${account.libraries.length === 1 ? 'library' : 'libraries'}`
            }
          >
            <section aria-labelledby="libraries-title">
              {account.libraries.length === 0 ? (
                <p className="text-ink-soft">No libraries are reachable with this key.</p>
              ) : (
                <ul className="divide-y divide-ink/20 border-y border-ink/20">
                  {account.libraries.map((library) => (
                    <li
                      key={`${library.type}:${library.id}`}
                      className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 py-3"
                    >
                      <span className="font-bold">{libraryName(library)}</span>
                      <span className="text-[0.9rem] text-ink-soft">
                        {libraryKind(library)}, {libraryAccess(library).toLowerCase()}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </Drawer>
        )}
      </div>

      {/* One row for both ways out of the page (owner, 2026-12-22: "I think they could fit in
          the same row"). They read as a pair because they are a pair: one deletes the key and
          keeps the session, the other keeps the key and ends the session, and stacked they
          looked like two unrelated things a person had to weigh in turn. Leaving sits at the far
          right, where the eye looks for the way out of a page, and the row is bottom-aligned
          so it lines up with the confirm panel's own buttons rather than floating beside its
          paragraph. It wraps only when the sheet is too narrow to hold both. */}
      <div className="mt-8 flex flex-wrap items-end gap-x-8 gap-y-3 border-t-2 border-dashed border-ink/30 pt-5">
        {disconnect.status === 'confirming' || disconnect.status === 'working' || disconnect.status === 'failed' ? (
          <Confirm disconnect={disconnect} working={working} onCancel={onCancel} onConfirm={onConfirm} />
        ) : (
          <button type="button" onClick={onAsk} className="pen-button pen-button-small">
            Disconnect Zotero key
          </button>
        )}
        {/* ml-auto rather than the row's justify-between: when the two cannot fit and
            Sign out wraps to its own line, justify-between drops it at the left edge
            of that line, while an auto margin keeps it on the right (owner,
            2026-12-22: "when it stacks like this the signout should still be in the
            right side"). */}
        <div className="ml-auto">
          <SignOut status={signOut} onSignOut={onSignOut} />
        </div>
      </div>

      <AccountDeletion api={api} onScheduled={onDeletionScheduled} onSignedOut={onSignedOut} />
    </>
  );
}

/** The pending-deletion notice: the date, what stays anonymised, Cancel deletion, and Sign out. */
interface PendingDeletionProps {
  readonly scheduledFor: string;
  readonly cancel: CancelStatus;
  readonly signOut: SignOutStatus;
  readonly onCancel: () => void;
  readonly onSignOut: () => void;
}

function PendingDeletion({ scheduledFor, cancel, signOut, onCancel, onSignOut }: PendingDeletionProps) {
  const working = cancel.status === 'working';
  const date = deletionDateLabel(scheduledFor);
  return (
    <section aria-labelledby="pending-deletion-title" className="delete-account-pending">
      <Heading>
        <span id="pending-deletion-title">Your account is scheduled for deletion</span>
      </Heading>
      <p role="status" className="mt-6 max-w-xl text-[1.1rem] text-ink-soft">
        Your account and personal data will be deleted on <time dateTime={scheduledFor}>{date}</time>. You are signed
        out on every device and browser, and connected assistants and MCP agents no longer have access.
      </p>
      <ul className="mt-4 max-w-xl list-disc space-y-2 pl-5 text-[1rem] leading-relaxed text-ink-soft">
        <li>
          Deleting removes your account, your stored Zotero key, access tokens, usage counts, copies of files and
          records that identify you.
        </li>
        <li>
          Donation records and a log of actions stay under an anonymous placeholder, with your email and name removed.
        </li>
        <li>
          Signing in with Google during the 7 days brings you back here. Choose Cancel deletion to keep your account;
          old sessions and connected agents stay revoked.
        </li>
      </ul>
      <div className="mt-8 flex flex-wrap items-end gap-x-8 gap-y-3 border-t-2 border-dashed border-ink/30 pt-5">
        <button
          type="button"
          onClick={onCancel}
          disabled={working}
          className="delete-account-cancel pen-button pen-button-small"
        >
          {working ? 'Cancelling…' : 'Cancel deletion'}
        </button>
        <div className="ml-auto">
          <SignOut status={signOut} onSignOut={onSignOut} />
        </div>
      </div>
      {cancel.status === 'failed' && (
        <p role="alert" className="mt-4 text-[1rem] text-red-pen">
          {cancel.message}
        </p>
      )}
    </section>
  );
}

/** A marked-up note in the sheet, not an alert: this stays true after the paste and until the key is replaced. */
function WriteScopeNotice({ warning }: { readonly warning: WriteScopeWarning }) {
  const scope =
    warning.scope === 'user'
      ? 'your personal Zotero library'
      : warning.count === 1
        ? 'one group library'
        : `${warning.count} group libraries`;

  return (
    <section
      aria-labelledby="write-scope-title"
      className="mt-6 border-y-2 border-dashed border-red-pen/70 bg-paper-old/50 px-4 py-5"
    >
      <h2 id="write-scope-title" className="font-pen text-[1.9rem] leading-none text-red-pen">
        this key can make changes
      </h2>
      <p className="mt-3 max-w-xl text-[1.05rem] text-ink">
        It can write to {scope}; anything holding a copy could edit or delete records there.
      </p>
      <p className="mt-2 max-w-xl text-[0.95rem] text-ink-soft">
        For a key that cannot write, create one with <strong>Read</strong> access at{' '}
        <a
          href={ZOTERO_KEYS_URL}
          target="_blank"
          rel="noreferrer noopener"
          className="underline decoration-blue-pen decoration-2 underline-offset-4"
        >
          zotero.org/settings/keys
        </a>{' '}
        and connect that instead.
      </p>
    </section>
  );
}

interface ConfirmProps {
  readonly disconnect: DisconnectStatus;
  readonly working: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/** The confirmation names what disconnecting does and what it does not. */
function Confirm({ disconnect, working, onCancel, onConfirm }: ConfirmProps) {
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    keepRef.current?.focus();
  }, []);

  // flex-1 min-w-0: the panel takes what is left instead of forcing the footer row to
  // wrap, so Sign out keeps the right edge while this is open (owner, 2026-12-22: "it
  // should still be on the same row when we remove key").
  return (
    <fieldset aria-labelledby="confirm-title" className="m-0 min-w-0 flex-1 border-0 p-0">
      <legend id="confirm-title" className="p-0 font-serif text-[1.3rem] font-bold">
        Remove this key from {PRODUCT_NAME}?
      </legend>
      <p className="mt-2 max-w-xl text-ink-soft">
        {PRODUCT_NAME} will delete its encrypted copy of the key. The key itself remains valid at zotero.org until you
        delete it there.
      </p>
      {disconnect.status === 'failed' && (
        <p role="alert" className="mt-3 text-red-pen">
          {disconnect.message}
        </p>
      )}
      <div className="mt-5 flex flex-wrap items-center gap-6">
        <button type="button" onClick={onConfirm} disabled={working} className="pen-button pen-button-small">
          {working ? 'Removing…' : 'Remove key'}
        </button>
        <button
          ref={keepRef}
          type="button"
          onClick={onCancel}
          disabled={working}
          className="font-serif text-[1rem] text-ink underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-blue-pen"
        >
          Keep it
        </button>
      </div>
    </fieldset>
  );
}
