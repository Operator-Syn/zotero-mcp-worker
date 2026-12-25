import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { PRODUCT_NAME } from '~/content/site';
import type { AccessToken, ConnectApi, CreatedAccessToken } from '~/lib/api';
import { Drawer } from './Drawer';

/** The label field's cap, matching what the server accepts (it answers its own words if this ever drifts). */
const LABEL_MAX = 60;

/**
 * What the copy button says. The button is its own confirmation: a status line that appears under it
 * reflowed the whole panel, so the label carries the news instead and the hidden sizer below keeps
 * the width fixed.
 */
const COPY_LABEL: Record<Copied, string> = {
  idle: 'Copy token',
  copied: 'Copied',
  failed: 'Copy failed',
};

type Load =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly connected: boolean;
      readonly tokens: readonly AccessToken[];
      readonly limit: number;
    }
  | { readonly status: 'failed'; readonly message: string };

type Revoking =
  | { readonly id: string; readonly phase: 'confirming' }
  | { readonly id: string; readonly phase: 'working' }
  | { readonly id: string; readonly phase: 'failed'; readonly message: string };

type Copied = 'idle' | 'copied' | 'failed';

interface AccessTokensProps {
  readonly api: ConnectApi;
  /** The address an assistant is given, the same one the next-steps section names. */
  readonly address: string;
  /** The session ended while the panel was open: the page, not the panel, says so. */
  readonly onSignedOut: (message: string) => void;
}

function day(iso: string): string {
  return new Date(iso).toLocaleDateString([], { dateStyle: 'medium' });
}

function moment(epochMs: number): string {
  return new Date(epochMs).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * Access tokens: a way in for an assistant that cannot complete the usual sign-in. A person makes one here, sees it
 * once, pastes it into the assistant as a bearer header, and revokes it when they are done with it.
 *
 * The token is the only secret this page ever holds besides the Zotero key, so it is held the same way: in component
 * state until the person dismisses it (or leaves the page), never in storage, a URL, a cookie or a log. The server
 * keeps only a hash, so there is no way to show it again, and this panel says so before it matters.
 */
export function AccessTokens({ api, address, onSignedOut }: AccessTokensProps) {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [shown, setShown] = useState<CreatedAccessToken | null>(null);
  const [copied, setCopied] = useState<Copied>('idle');
  const [making, setMaking] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<Revoking | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const tokenField = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  // Held in a ref so a parent that passes a new function each render cannot make the list load again.
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;

  useEffect(() => {
    let current = true;
    void api.listTokens().then((result) => {
      if (!current) return;
      if (result.kind === 'signed-out') {
        signedOut.current(result.message);
        return;
      }
      if (result.kind === 'failed') {
        setLoad({ status: 'failed', message: result.message });
        return;
      }
      setLoad({ status: 'ready', connected: result.connected, tokens: result.tokens, limit: result.limit });
    });
    return () => {
      current = false;
    };
  }, [api]);

  // A new token is selected as it appears, so one copy gesture takes all of it.
  useEffect(() => {
    if (shown !== null) {
      tokenField.current?.focus();
      tokenField.current?.select();
    }
  }, [shown]);

  async function make(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (making || load.status !== 'ready') return;
    const field = event.currentTarget.elements.namedItem('label');
    if (!(field instanceof HTMLInputElement)) return;
    const label = field.value.trim();
    if (label === '') return;

    setMaking(true);
    setFormError(null);
    setNotice(null);
    const result = await api.createToken(label);
    setMaking(false);
    switch (result.kind) {
      case 'signed-out':
        signedOut.current(result.message);
        return;
      case 'refused':
      case 'failed':
        setFormError(result.message);
        return;
      case 'created': {
        const { id, label: name, createdAt, lastUsedAt } = result.created;
        const listed: AccessToken = { id, label: name, createdAt, lastUsedAt };
        setShown(result.created);
        setCopied('idle');
        setLoad((previous) =>
          previous.status === 'ready' ? { ...previous, tokens: [...previous.tokens, listed] } : previous,
        );
        formRef.current?.reset();
      }
    }
  }

  async function copy(token: string) {
    try {
      await navigator.clipboard.writeText(token);
      setCopied('copied');
    } catch {
      setCopied('failed');
    }
  }

  async function revoke(token: AccessToken) {
    setRevoking({ id: token.id, phase: 'working' });
    const result = await api.revokeToken(token.id);
    switch (result.kind) {
      case 'signed-out':
        signedOut.current(result.message);
        return;
      case 'failed':
        setRevoking({ id: token.id, phase: 'failed', message: result.message });
        return;
      case 'gone':
      case 'revoked':
        // Either way the token is not there any more; the list says so.
        setRevoking(null);
        if (shown?.id === token.id) setShown(null);
        setNotice(
          result.kind === 'revoked'
            ? `Revoked ${token.label}. It stopped working at once.`
            : `${token.label} was already gone.`,
        );
        setLoad((previous) =>
          previous.status === 'ready'
            ? { ...previous, tokens: previous.tokens.filter((row) => row.id !== token.id) }
            : previous,
        );
    }
  }

  const summary =
    load.status === 'loading'
      ? 'Reading…'
      : load.status === 'failed'
        ? 'Could not read them'
        : !load.connected
          ? 'Connect a key first'
          : load.tokens.length === 0
            ? `None yet, up to ${load.limit}`
            : `${load.tokens.length} of ${load.limit} tokens`;

  return (
    <Drawer
      id="tokens"
      title="access tokens"
      summary={summary}
      label="tokens"
      tag={load.status === 'ready' && load.connected ? `${load.tokens.length} / ${load.limit}` : '…'}
      folders={load.status === 'ready' && load.connected ? load.tokens.length : 0}
      // A token on show is a secret in the page; shutting the drawer is walking away from it, so it is forgotten.
      onToggle={(open) => {
        if (!open) setShown(null);
      }}
    >
      <section aria-labelledby="tokens-title">
        <p className="max-w-xl text-[1.05rem] text-ink-soft">
          For an assistant that cannot sign in the usual way. Make a token, then enter these three things in its
          settings.
        </p>
        <dl className="mt-4 max-w-xl divide-y-2 divide-dashed divide-ink/30 border-y-2 border-dashed border-ink/30">
          <Setting name="Address">
            <code className="select-all break-all font-code text-[0.95rem] text-ink">{address}</code>
          </Setting>
          <Setting name="Header name">
            <code className="select-all font-code text-[0.95rem] text-ink">Authorization</code>
          </Setting>
          <Setting name="Header value">
            <code className="select-all font-code text-[0.95rem] text-ink">Bearer zmcp_…</code>
          </Setting>
        </dl>
        <p className="mt-2 max-w-xl text-[0.95rem] text-ink-soft">
          Your token goes where the dots are, after one space.
        </p>

        {load.status === 'loading' && (
          <p role="status" className="mt-4 text-ink-soft">
            Reading your tokens&hellip;
          </p>
        )}
        {load.status === 'failed' && (
          <p role="alert" className="mt-4 text-[1.05rem] text-red-pen">
            {load.message}
          </p>
        )}

        {shown !== null && (
          <fieldset className="m-0 mt-6 min-w-0 max-w-xl border-2 border-ink p-4">
            <legend className="px-1 font-serif text-[1.2rem] font-bold">
              Copy this token now. It is shown only once.
            </legend>
            <p className="mt-2 text-[0.95rem] text-ink-soft">
              {PRODUCT_NAME} keeps only a one-way hash, so it cannot show it again. It works like a password: anyone who
              has it can use your connected Zotero key through {PRODUCT_NAME} until you revoke it.
            </p>
            <label htmlFor="new-token" className="mt-4 block font-pen text-[1.6rem] leading-none text-blue-pen">
              {shown.label}
            </label>
            <input
              id="new-token"
              ref={tokenField}
              readOnly
              value={shown.token}
              autoComplete="off"
              spellCheck={false}
              onFocus={(event) => event.currentTarget.select()}
              className="mt-2 block w-full border-0 border-b-2 border-ink bg-transparent px-1 py-2 font-code text-[0.95rem] text-ink focus:outline-none focus-visible:border-blue-pen"
            />
            <div className="mt-4 flex flex-wrap items-center gap-6">
              {/*
              The confirmation is the button's own label, not a paragraph under it: a line that appears
              and disappears reflowed the whole panel every time someone copied. The hidden copy of the
              longer label pins the width in the same grid cell, so the hand-written font cannot make
              `Copied` narrower than `Copy token` and shove the next button sideways.
            */}
              <button type="button" onClick={() => void copy(shown.token)} className="pen-button pen-button-small">
                <span className="grid">
                  <span aria-hidden="true" className="invisible [grid-area:1/1]">
                    Copy token
                  </span>
                  <span className="[grid-area:1/1]">{COPY_LABEL[copied]}</span>
                </span>
              </button>
              <button
                type="button"
                onClick={() => setShown(null)}
                className="min-h-11 font-serif text-[1rem] text-ink underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-blue-pen disabled:opacity-55"
              >
                I have copied it
              </button>
              <p role="status" className="sr-only">
                {copied === 'copied' ? 'Copied to the clipboard.' : ''}
              </p>
            </div>
            {copied === 'failed' && (
              <p role="alert" className="mt-3 text-[0.95rem] text-red-pen">
                This browser would not copy it. Select the text above and copy it yourself.
              </p>
            )}
          </fieldset>
        )}

        {notice !== null && (
          <p role="status" className="mt-4 text-[1.05rem] text-ink">
            {notice}
          </p>
        )}

        {load.status === 'ready' && (
          <>
            {load.tokens.length === 0 ? (
              <p className="mt-6 text-ink-soft">You have no access tokens.</p>
            ) : (
              <ul className="mt-6 max-w-xl divide-y-2 divide-dashed divide-ink/30">
                {load.tokens.map((token) => (
                  <Row
                    key={token.id}
                    token={token}
                    revoking={revoking?.id === token.id ? revoking : null}
                    onAsk={() => setRevoking({ id: token.id, phase: 'confirming' })}
                    onCancel={() => setRevoking(null)}
                    onConfirm={() => void revoke(token)}
                  />
                ))}
              </ul>
            )}

            {load.connected ? (
              <form ref={formRef} onSubmit={(event) => void make(event)} className="mt-6 max-w-xl">
                <label htmlFor="token-label" className="font-pen text-[1.6rem] leading-none text-blue-pen">
                  Name for a new token
                </label>
                <input
                  id="token-label"
                  name="label"
                  type="text"
                  required
                  maxLength={LABEL_MAX}
                  autoComplete="off"
                  readOnly={making}
                  disabled={load.tokens.length >= load.limit}
                  aria-invalid={formError !== null}
                  aria-describedby={formError === null ? 'token-count' : 'token-count token-error'}
                  className="mt-2 block w-full border-0 border-b-2 border-ink bg-transparent px-1 py-2 text-[1.05rem] text-ink focus:outline-none focus-visible:border-blue-pen disabled:opacity-50"
                />
                <p id="token-count" className="mt-3 text-[0.95rem] text-ink-soft">
                  {load.tokens.length} of {load.limit} tokens.
                  {load.tokens.length >= load.limit && ' Revoke one to make another.'}
                </p>
                {formError !== null && (
                  <p id="token-error" role="alert" className="mt-3 text-[1.05rem] text-red-pen">
                    {formError}
                  </p>
                )}
                <button
                  type="submit"
                  disabled={making || load.tokens.length >= load.limit}
                  className="pen-button pen-button-small mt-4"
                >
                  {making ? 'Making…' : 'Make a token'}
                </button>
              </form>
            ) : (
              <p className="mt-6 text-ink-soft">Connect a Zotero key before making a token.</p>
            )}
          </>
        )}
      </section>
    </Drawer>
  );
}

/** One of the three things an assistant is given, named on the left and shown on the right. */
function Setting({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-y-1 py-2 min-[30rem]:grid-cols-[7.5rem_minmax(0,1fr)] min-[30rem]:items-baseline min-[30rem]:gap-x-4">
      <dt className="text-[0.95rem] text-ink-soft">{name}</dt>
      <dd className="m-0 min-w-0">{children}</dd>
    </div>
  );
}

interface RowProps {
  readonly token: AccessToken;
  readonly revoking: Revoking | null;
  readonly onAsk: () => void;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

function Row({ token, revoking, onAsk, onCancel, onConfirm }: RowProps) {
  const working = revoking?.phase === 'working';
  return (
    <li className="py-4">
      <p className="font-serif text-[1.15rem] font-bold">{token.label}</p>
      <p className="mt-1 text-[0.95rem] text-ink-soft">
        Made {day(token.createdAt)},{' '}
        {token.lastUsedAt === null ? 'never used' : `last used around ${moment(token.lastUsedAt)}`}
      </p>
      {revoking === null ? (
        <button
          type="button"
          onClick={onAsk}
          aria-label={`Revoke ${token.label}`}
          className="pen-button pen-button-small mt-3"
        >
          Revoke
        </button>
      ) : (
        <fieldset className="m-0 mt-3 min-w-0 border-0 p-0">
          <legend className="p-0 text-[1rem]">Revoke {token.label}? An assistant using it loses access at once.</legend>
          {revoking.phase === 'failed' && (
            <p role="alert" className="mt-2 text-red-pen">
              {revoking.message}
            </p>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-6">
            <button type="button" onClick={onConfirm} disabled={working} className="pen-button pen-button-small">
              {working ? 'Revoking…' : 'Revoke it'}
            </button>
            <button
              type="button"
              onClick={onCancel}
              disabled={working}
              className="min-h-11 font-serif text-[1rem] text-ink underline decoration-blue-pen decoration-2 underline-offset-4 hover:text-blue-pen disabled:opacity-55"
            >
              Keep it
            </button>
          </div>
        </fieldset>
      )}
    </li>
  );
}
