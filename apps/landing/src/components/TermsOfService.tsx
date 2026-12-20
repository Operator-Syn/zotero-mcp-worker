import { GOVERNING_LAW } from '~/content/legal';
import { PRODUCT_NAME } from '~/content/site';
import { LegalPage, LegalSection, WhoWeAre } from './LegalPage';

/**
 * What the service does and refuses is taken from `apps/mcp/AGENTS.md` and `apps/auth/AGENTS.md`: writes are opt-in,
 * a permanent delete needs a matching confirmation, a key can be disconnected. No price, no limit and no uptime figure
 * appears because none has been decided; the page says so instead of inventing one. It also never says Zotero has
 * agreed to anything, because it has not.
 */
export function TermsOfService() {
  return (
    <LegalPage
      title="Terms of service"
      summary={`These are the terms on which ${PRODUCT_NAME} lets your AI assistant read, and if you allow it, change, your Zotero library. By signing in and connecting a key you agree to them.`}
      other={{ href: '/privacy', label: 'Privacy policy' }}
    >
      <LegalSection title="Who this is">
        <WhoWeAre />
      </LegalSection>

      <LegalSection title="What the service is">
        <p>
          {PRODUCT_NAME} is a server your AI assistant connects to. With a Zotero API key you provide, it searches and
          reads your library. Changing it (creating, editing, moving to the trash and deleting items) is switched off
          unless it is enabled for your connection, and there is no way for you to enable it yet. The service is not
          open to everyone yet and it may change, pause or end while it is being built.
        </p>
        <p>
          {PRODUCT_NAME} is not affiliated with Zotero. Zotero is a separate service with its own terms, which still
          apply to you. We reach it through its public API, and we do not control it: if Zotero changes or restricts
          that access, the service may stop working or change.
        </p>
      </LegalSection>

      <LegalSection title="Your account and your key">
        <ul>
          <li>
            Use only a Zotero account and a key you are entitled to use. You are responsible for what the key can do.
          </li>
          <li>
            The key decides how far the service reaches. Give it only the access you want your assistant to have, and
            revoke it at Zotero whenever you like. Disconnecting on the Connect page also deletes our copy at once.
          </li>
          <li>Keep your sign-in and your assistant&apos;s access to it private. Actions taken with it are yours.</li>
        </ul>
      </LegalSection>

      <LegalSection title="Changes made to your library">
        <p>
          Where writes are enabled for your connection, your assistant can change your library, and it decides what to
          change from what you ask it. The service refuses a permanent delete unless the request names the exact item,
          and moving something to the trash can be undone, but neither protects you from an instruction you did not mean
          to give. Keep your own backups of anything you cannot afford to lose.
        </p>
      </LegalSection>

      <LegalSection title="Using it properly">
        <ul>
          <li>
            Do not use the service to break the law, to break Zotero&apos;s terms, or to reach a library you have no
            right to.
          </li>
          <li>Do not try to get around its limits, its sign-in or its permission checks, or to overload it.</li>
          <li>Do not use it to harm other people or their data.</li>
        </ul>
        <p>We may refuse, limit or suspend a connection that breaks these rules or puts the service at risk.</p>
      </LegalSection>

      <LegalSection title="Cost">
        <p>
          No charge is made at present. Paid plans are not offered. If they are introduced, the price and the terms of
          payment will be shown to you before you pay, and these terms will be updated.
        </p>
      </LegalSection>

      <LegalSection title="No promises about availability">
        <p>
          The service is provided as it is. We do not promise it will be available, uninterrupted, fast or free of
          errors, or that what it returns is complete or correct. Check anything that matters against Zotero itself.
        </p>
      </LegalSection>

      <LegalSection title="Our responsibility">
        <p>
          To the extent the law allows, we are not liable for loss or damage that comes from using the service, from its
          being unavailable, or from what your assistant or another provider does with your library, including a loss of
          data. Nothing here limits a liability that the law does not allow to be limited.
        </p>
      </LegalSection>

      <LegalSection title="Ending">
        <p>
          You can stop at any time by disconnecting and revoking your key. We can end or suspend access, with or without
          notice where the service or other people are at risk. How we handle your data after that is in the{' '}
          <a href="/privacy">privacy policy</a>.
        </p>
      </LegalSection>

      <LegalSection title="Law">
        <p>
          These terms are governed by the laws of {GOVERNING_LAW}. A dispute about them is for the courts of{' '}
          {GOVERNING_LAW}.
        </p>
      </LegalSection>

      <LegalSection title="Changes">
        <p>
          When these terms change, the date at the top changes with them. If you keep using the service after that, you
          accept the new terms.
        </p>
      </LegalSection>
    </LegalPage>
  );
}
