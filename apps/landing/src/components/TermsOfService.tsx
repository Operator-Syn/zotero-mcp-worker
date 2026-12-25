import { ACCOUNT_DELETION_DAYS, GOVERNING_LAW } from '~/content/legal';
import { PRODUCT_NAME } from '~/content/site';
import { Key, LegalPage, type LegalSectionSpec, WhoWeAre } from './LegalPage';

/**
 * What the service does and refuses is taken from `apps/mcp/AGENTS.md` and `apps/auth/AGENTS.md`: writes are opt-in,
 * a permanent delete needs a matching confirmation, a key can be disconnected. No price, no limit and no uptime figure
 * appears because none has been decided; the page says so instead of inventing one. It also never says Zotero has
 * agreed to anything, because it has not. Rewording the prose never changes what it claims.
 */
const SECTIONS: readonly LegalSectionSpec[] = [
  {
    id: 'who',
    title: 'Who we are',
    body: <WhoWeAre />,
  },
  {
    id: 'service',
    title: `What ${PRODUCT_NAME} is`,
    body: (
      <>
        <p>
          {PRODUCT_NAME} is a server your AI assistant connects to. With a Zotero API key you provide, it searches and
          reads your library. Changing the library (creating, editing, moving to the trash and deleting items) is
          switched off unless it is enabled for your connection, and there is no way for you to enable it yet. The
          service is open to anyone with a Google account and a Zotero key, and it may change, pause or end while it is
          being built.
        </p>
        <p>
          {PRODUCT_NAME} is not affiliated with Zotero. Zotero is a separate service with its own terms, which still
          apply to you. We reach it through its public API and do not control it, so if Zotero changes or restricts that
          access, {PRODUCT_NAME} may stop working or change.
        </p>
      </>
    ),
  },
  {
    id: 'account',
    title: 'Your account and your key',
    body: (
      <>
        <p>Use only a Zotero account and a key you are entitled to use. You are responsible for what the key can do.</p>
        <p>
          The key decides how far the service reaches, so give it only the access you want your assistant to have. You
          can revoke it at Zotero whenever you like, and disconnecting on the Connect page deletes our copy at once.
        </p>
        <p>
          Keep your sign-in, and your assistant&apos;s access to it, private. What is done with them is done in your
          name.
        </p>
        <p>
          You can delete your account from the Connect page. The request signs you out of every browser and revokes
          every assistant&apos;s access at once, and schedules deletion for {ACCOUNT_DELETION_DAYS} days later. During
          that grace period, signing in with Google shows the pending notice and lets you choose Cancel deletion. If you
          do not cancel, your stored Zotero key, your connections, access tokens, usage counts, download links, sessions
          and account record are deleted when the scheduled sweep runs, along with the copies of files kept under your
          connections. Donation and redeem-code records and the log of changes are kept anonymised under a deleted-user-
          placeholder, without your email, display name or identifiers, and backups hold the earlier record until they
          expire.
        </p>
      </>
    ),
  },
  {
    id: 'changes-to-library',
    title: 'Changes made to your library',
    body: (
      <>
        <p>
          Where writes are enabled for your connection, your assistant can change your library, and it decides what to
          change from what you ask it. The service refuses a permanent delete unless the request names the exact item,
          and moving something to the trash can be undone, but neither protects you from an instruction you did not mean
          to give.
        </p>
        <p>
          <Key>Keep your own backups of anything you cannot afford to lose.</Key>
        </p>
      </>
    ),
  },
  {
    id: 'use',
    title: 'Using it properly',
    body: (
      <>
        <p>
          Do not use the service to break the law or Zotero&apos;s terms, or to reach a library you have no right to. Do
          not try to get around its limits, its sign-in or its permission checks, and do not overload it or use it to
          harm other people or their data.
        </p>
        <p>We may refuse, limit or suspend a connection that breaks these rules or puts the service at risk.</p>
      </>
    ),
  },
  {
    id: 'cost',
    title: 'Cost',
    body: (
      <>
        <p>
          No charge is made for using the service. Paid plans are not offered, and connecting a library costs nothing.
          If paid plans are introduced, the price and the terms of payment will be shown to you before you pay, and
          these terms will be updated.
        </p>
        <p>
          You may choose to make a donation from the dashboard, or through a payment service such as Ko-fi. A donation
          made through Ko-fi is linked to your account when you enter the redeem code we email you on the dashboard, and
          a redeem code given for a donation is spent from the dashboard. A donation is voluntary and is not a payment
          for the service: it buys no access, no term and no promise, and it does not change who is allowed to connect.
          What it does is double the daily allowance for thirty days from the payment, from the day a Ko-fi donation is
          linked to your account or from the day a redeem code is spent, and a further donation made before that period
          ends adds the same again.
        </p>
        <p>
          Donations are not refundable. We record that a donation was received; PayPal handles a payment made through
          the dashboard under its own terms, and Ko-fi handles a payment made through its site under its own. A donation
          PayPal later reverses is recorded as reversed, and the time it added is not taken back. A redeem code can be
          spent once, and a Ko-fi donation can be linked to one account only.
        </p>
      </>
    ),
  },
  {
    id: 'availability',
    title: 'No promises about availability',
    body: (
      <p>
        The service is provided as it is. We do not promise it will be available, uninterrupted, fast or free of errors,
        or that what it returns is complete or correct. Check anything that matters against Zotero itself.
      </p>
    ),
  },
  {
    id: 'responsibility',
    title: 'Our responsibility',
    body: (
      <p>
        To the extent the law allows, we are not liable for loss or damage that comes from using the service, from its
        being unavailable, or from what your assistant or another provider does with your library, including a loss of
        data. Nothing here limits a liability that the law does not allow to be limited.
      </p>
    ),
  },
  {
    id: 'ending',
    title: 'Ending',
    body: (
      <p>
        You can stop at any time by disconnecting and revoking your key. We may end or suspend access too, and where the
        service or other people are at risk we may do so without notice. How we handle your data after that is in the{' '}
        <a href="/privacy">privacy policy</a>.
      </p>
    ),
  },
  {
    id: 'law',
    title: 'Law',
    body: (
      <p>
        These terms are governed by the laws of {GOVERNING_LAW}. A dispute about them is for the courts of{' '}
        {GOVERNING_LAW}.
      </p>
    ),
  },
  {
    id: 'changes',
    title: 'Changes',
    body: (
      <p>
        When these terms change, the date at the top changes with them. If you keep using the service after that, you
        accept the new terms.
      </p>
    ),
  },
];

export function TermsOfService() {
  return (
    <LegalPage
      path="/terms"
      title="Terms of service"
      lede={`These are the terms on which ${PRODUCT_NAME} lets your AI assistant read your Zotero library and, if you allow it, change it. By signing in and connecting a key you agree to them.`}
      sections={SECTIONS}
    />
  );
}
