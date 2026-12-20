import { Drawer } from './Drawer';

/** The name Claude Code files the server under. A label the person can change; it is not an identifier anything checks. */
const SERVER_NAME = 'eisora';

/**
 * What to do after the key is stored: give an assistant the address, sign in, and check that it can see the libraries.
 *
 * The first paragraph is a statement about the deployment, not about the page, and it is the one that must not go
 * stale. While the production MCP Worker runs with `TENANCY_MODE` off it does not accept a customer's OAuth token, so
 * an assistant added now is refused; the paragraph says so. Rewrite it when tenancy goes on (`AGENTS.md`).
 */
interface NextStepsProps {
  /** The address an assistant is given: the MCP resource. Passed in, like the sign-in link, so a test can name the deployment. */
  readonly address: string;
}

export function NextSteps({ address }: NextStepsProps) {
  return (
    <Drawer
      id="next"
      title="what to do next"
      summary="The address, then four steps"
      label="setup"
      tag="4 steps"
      folders={4}
    >
      <section aria-labelledby="next-title">
        <p className="max-w-xl text-[1.05rem] text-ink">
          Your key is stored. To let an assistant read your library, give it the address below and sign in with the same
          Google account.
        </p>

        <ol className="mt-6 max-w-xl list-decimal space-y-6 pl-6 text-[1.05rem] marker:font-bold marker:text-blue-pen">
          <li>
            <p>Copy this address. It is what you give your assistant.</p>
            <p className="mt-2 select-all break-words border-2 border-ink/30 bg-ink/5 px-3 py-2 font-code text-[0.95rem] text-ink">
              {address}
            </p>
          </li>
          <li>
            <p>Add it to your assistant as a remote server.</p>
            <ul className="mt-2 space-y-3 text-[1rem] text-ink-soft">
              <li>
                <span className="font-bold text-ink">Claude.</span> Open Connectors, choose Add, then Custom connector,
                and paste the address.
              </li>
              <li>
                <span className="font-bold text-ink">Claude Code.</span> Run this, then type{' '}
                <code className="font-code">/mcp</code> in a session and choose Authenticate.
                <span className="mt-2 block select-all break-words border-2 border-ink/30 bg-ink/5 px-3 py-2 font-code text-[0.9rem] text-ink">
                  claude mcp add --transport http {SERVER_NAME} {address}
                </span>
              </li>
              <li>
                <span className="font-bold text-ink">Anything else.</span> Any app that can add a remote MCP server over
                HTTP, with sign-in, takes the same address.
              </li>
            </ul>
          </li>
          <li>
            <p>
              Sign in when it asks. A Google sign-in opens: use the same Google account you used here. A different
              account is a different Eisora account, with no key stored. Then read the permissions listed and approve.
            </p>
          </li>
          <li>
            <p>
              Check it. Ask your assistant which Zotero libraries it can see. It should list the ones above. If it
              cannot, nothing was changed in your library.
            </p>
          </li>
        </ol>
      </section>
    </Drawer>
  );
}
