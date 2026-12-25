import { ACCOUNT_DELETION_DAYS, BACKUP_DAYS, FILE_COPY_DAYS, TIME_TRAVEL_DAYS } from '~/content/legal';
import { PRODUCT_NAME } from '~/content/site';
import { CookieList, Item, Key, LegalPage, type LegalSectionSpec, WhoWeAre } from './LegalPage';

/**
 * Every statement here is held by something: the schema in `packages/core/migrations` (what is stored), `apps/auth`
 * (what is asked of Google and which cookies are set), `apps/mcp` (what is encrypted and what disconnect removes), and
 * Cloudflare's published description of its analytics beacon. `tests/legal.test.tsx` reads the code behind the
 * numbers. Where the code does not say, the page does not. The prose is written to be read, but rewording it never
 * changes what it claims: a claim changes only with the code behind it.
 */
const SECTIONS: readonly LegalSectionSpec[] = [
  {
    id: 'who',
    title: 'Who we are',
    body: <WhoWeAre />,
  },
  {
    id: 'kept',
    title: 'What we keep about you',
    body: (
      <>
        <Item title="Your sign-in">
          You sign in with Google. We ask Google for your identifier and your email address, and for nothing else, and
          we keep both. Your Google identifier is what identifies you. The email is shown back to you and is not used to
          decide who you are.
        </Item>
        <Item title="Mail we send you">
          The first time you sign in we send a welcome, with the steps to connect your library and the address to give
          your assistant. We send a message each time a Zotero key is connected or removed, and each time an access
          token is created or revoked. When a key is connected it says what the assistant can now do, what is stored and
          how to disconnect; when one is removed it says what was deleted and how to connect again. A message about a
          token names the label you gave it and never the token itself. When you ask us to delete your account we send a
          farewell, which says when the account will be deleted, what is kept without your name and how to cancel. We
          also send a receipt when a donation made from the dashboard is paid, a notice when the day&apos;s allowance is
          spent or a boost is ending, and a notice when this policy or the terms change. Messages about your account go
          through Mailjet, which receives your email address to deliver them and nothing else. We keep a record of each
          message we send: which message, which address, what Mailjet answered and when, so the same message can never
          be sent twice. If you agree to receive news or updates from Eisora, we keep that decision against your email
          address and the kind of message, with when you made it and the exact words you were shown at the time. We do
          not send those messages without that record, and you can stop them from a link in any of them without signing
          in. Each such message carries a removal link, and we keep a one-way hash of it, with the address and the kind
          of message it can end, so the link cannot be read back from our database.
        </Item>
        <Item title="Your Zotero key">
          You paste in a Zotero API key so the service can reach your library, and we keep it encrypted with
          AES-256-GCM, bound to your connection so it cannot be opened as anyone else&apos;s. We decrypt it to make the
          requests your assistant asks for, and when you open the Connect page, to ask Zotero what the key can reach so
          we can show you. That live check is not stored. Alongside the key we keep your Zotero user number, the time
          you added it and the permissions Zotero reported for the key when you added it: what it can read and write,
          for your own library and for each group. The Connect page uses them to repeat its warning about a key that can
          write. They are not the key, and disconnecting deletes them with it.
        </Item>
        <Item title="Access tokens">
          The tokens that let your assistant call the service are kept only as one-way hashes, so we cannot read them
          back.
        </Item>
        <Item title="Your signed-in session">
          While you are signed in on the Connect page we keep a record that ties your browser to your account: your
          account number, when you signed in and when the session ends. The cookie holds only a random identifier. The
          record is kept in two places of ours, so that a fault in one does not sign you out, and in our database it is
          filed under a one-way hash of that identifier, so the database cannot be turned back into a working cookie.
          Signing out or disconnecting deletes it, and it ends by itself after the lifetimes in the cookie list. While a
          sign-in is under way we also keep, for ten minutes at most, where you will land afterwards and a one-way hash
          of a value held by your browser; finishing the sign-in deletes it.
        </Item>
        <Item title="Whether you are in the beta">
          Admission is decided by a person, not by signing in. For each connection we keep whether it was admitted,
          when, a label naming the operator who decided and an optional note: nothing about what your library contains.
          It is kept after you disconnect.
        </Item>
        <Item title="Download links">
          When an assistant stores a copy of a PDF for you, we also make a link to that copy. We keep a one-way hash of
          the link, which copy it opens and when it ends, ten minutes after it was made, and nothing from which the link
          can be rebuilt. Anyone who holds the link can open that one file until it ends. Disconnecting your key deletes
          your links along with your stored copies.
        </Item>
        <Item title="Your access tokens">
          If you make an access token for an assistant that cannot sign in, we keep a one-way hash of it, the label you
          gave it, when you made it and roughly when it was last used, and nothing from which the token can be read
          back. You can hold up to five. Revoking one deletes it at once, and disconnecting your key deletes them all.
        </Item>
        <Item title="Counts of your requests">
          For each connection we keep a running total of the requests made that day, which is how the daily limit is
          applied, and a balance of how many requests are left right now, which is how a burst is paced. Both hold
          counts and times only — no content. We also keep which warning about the day&apos;s allowance you have already
          been given — at half, at three quarters, at ninety percent, and when it is spent — so that a warning is said
          once rather than on every request. That record holds which kind of warning, which threshold, the day and the
          time, and nothing about your library or your questions.
        </Item>
        <Item title="A record of what happened to your connection">
          For each connection we keep a short log of the changes made to it: that a key was connected or disconnected,
          which account did it and when, including whether a donation was received or refunded. A donation record keeps
          its amount and when it arrived, was spent or was linked, PayPal&apos;s event identifier when PayPal handled
          the payment, and the account that spent a redeem code. It names the kind of change and never what was in your
          library, so no title, note, search or file is ever written into it. It is kept after you disconnect, and we
          delete it when you ask us to delete your account record.
        </Item>
        <Item title="Donations and redeem codes">
          A donation paid through PayPal or Ko-fi is recorded with its amount, its currency and when it arrived. A
          donation paid through PayPal also keeps the invoice we sent, whether it was paid, reversed or cancelled, and
          PayPal&apos;s identifiers for the invoice and the event. A donation paid another way and turned into a redeem
          code keeps a one-way hash of the code, its amount, when it was issued and, once it is spent, when and which
          connection spent it; the code itself is not kept. A donation made through Ko-fi keeps the payment&apos;s own
          reference, its amount and currency, when it arrived and what we did with it, with the supporter&apos;s display
          name and, if they chose to share it, their email address, so we can send the redeem code by email; entering
          that code on the dashboard links the donation to your account. Once it is linked, we also keep when it was
          linked and which connection it added the time to. Donation records are kept after you disconnect, and we
          delete what names you when you ask us to delete your account record, or when you write to us about a Ko-fi
          payment made without an account.
        </Item>
        <Item title="Your assistant and what you let it do">
          So that we recognise your assistant when it returns, we keep what it told us about itself: its name, its
          redirect address and any contact details it gave. We also keep the grant you approved, which is your account
          number, the permissions you agreed to and when they expire. The grant record carries your email address,
          encrypted.
        </Item>
        <Item title="Copies of files">
          When your assistant asks for a PDF or for page images, we keep a copy in our own storage for {FILE_COPY_DAYS}{' '}
          days and then delete it. The copy is filed under the library number, the attachment&apos;s key and the
          file&apos;s name.
        </Item>
        <p>
          <Key>We do not keep a copy of your library&apos;s references, notes or collections.</Key> They are fetched
          from Zotero when your assistant asks and passed straight to it.
        </p>
      </>
    ),
  },
  {
    id: 'assistant',
    title: 'Your AI assistant',
    body: (
      <p>
        What the service returns goes to the assistant you connected, such as Claude or ChatGPT, and that company
        handles it under its own privacy policy, which we do not control. Connect only an assistant you are content to
        share the relevant parts of your library with.
      </p>
    ),
  },
  {
    id: 'cookies',
    title: 'Cookies and measurement',
    body: (
      <>
        <p>We set two cookies, both only to make sign-in work. Neither is used for advertising or tracking.</p>
        <CookieList />
        <p>
          This site&apos;s pages are measured with Cloudflare Web Analytics, which Cloudflare adds to the page. Each
          time a page loads, and again when you leave it, Cloudflare is told about the page view, the visit, how long
          the page took to load and its Core Web Vitals. Cloudflare keeps the individual measurements for 7 days and
          then keeps only totals, and it publishes the detail of what it records.
        </p>
        <p>
          The page also keeps one setting in your browser&apos;s local storage: whether you turned its animation on or
          off. It never leaves your browser.
        </p>
      </>
    ),
  },
  {
    id: 'others',
    title: 'Who else handles your data',
    body: (
      <>
        <p>
          <strong className="font-bold italic">Cloudflare</strong> hosts the service, stores its data and keeps the
          request logs and traces that any hosting provider keeps, including IP addresses. The addresses of the requests
          we make to Zotero can appear in them, and those can contain search text and item identifiers.
        </p>
        <p>
          <strong className="font-bold italic">Google</strong> signs you in, and handles your account under its own
          policy.
        </p>
        <p>
          When a check at Zotero fails, or a message we tried to send to you fails, Eisora records which part failed and
          what the other service answered, so that we can look it up when you write to us instead of guessing. That
          record names the kind of failure and the answer it gave; it never holds your Zotero key.
        </p>
        <p>
          <strong className="font-bold italic">Zotero</strong> receives the requests we make to its API with your key,
          and returns your library data.
        </p>
        <p>
          <strong className="font-bold italic">PayPal</strong> handles a donation if you choose to make one. To make the
          invoice we send PayPal the email address you signed in with and an internal connection identifier, and PayPal
          emails the invoice to that address. It tells us when the invoice is paid or refunded, and it handles the
          payment under its own policy.
        </p>
        <p>
          <strong className="font-bold italic">Ko-fi</strong> handles a donation made through its site. It tells us when
          a payment is made, with the amount, the currency, the supporter&apos;s display name and, if the supporter
          chose to share it, their email address, and it handles the payment under its own policy.
        </p>
        <p>
          <strong className="font-bold italic">Mailjet</strong> delivers the messages we send you. It receives your
          email address for that delivery and reports back whether the message was accepted; it handles that address
          under its own policy.
        </p>
        <p>
          <strong className="font-bold italic">A page-rendering service we run</strong> receives a PDF when your
          assistant asks for page images, and returns pictures of its pages.
        </p>
        <p>
          <Key>We do not sell your data and we do not use it for advertising.</Key>
        </p>
      </>
    ),
  },
  {
    id: 'removal',
    title: 'Keeping it, and removing it',
    body: (
      <>
        <Item title="Disconnecting">
          The Connect page has a disconnect button. It deletes your stored Zotero key and every access token you made,
          straight away. You can also revoke the key from your Zotero account at any time, which stops it working
          wherever it is held.
        </Item>
        <Item title="Copies of files">
          Copies of files are deleted {FILE_COPY_DAYS} days after they were made, including after you disconnect.
        </Item>
        <Item title="Your account record">
          Disconnecting does not remove your Google identifier, your email or your usage counts. You can delete your
          account from the Connect page. The request signs you out of every browser and revokes every assistant&apos;s
          access at once, and gives the account a {ACCOUNT_DELETION_DAYS}-day grace period. Signing in with Google
          during those days shows the pending notice, where Cancel deletion stops the process. If you do not cancel,
          after {ACCOUNT_DELETION_DAYS} days a scheduled sweep deletes your stored Zotero key, your connections and
          their access tokens, permissions, usage counts, notices, download links, sessions, or the record of the
          messages we sent you, the record of your email choices and the removal links for them, and your account
          record, along with the copies of files kept under your connections. Donation records, invoices, redeem-code
          records and the log of changes to your connection are kept, but anonymised: your email, display name and
          account and connection identifiers are removed or replaced by one random placeholder beginning deleted-user-,
          the log&apos;s actor is marked as the system, and the amounts, dates and statuses stay. Unspent redeem codes
          keep their capacity.
        </Item>
        <Item title="Backups">
          A copy of the database is taken every day and kept in our private storage for {BACKUP_DAYS} days, and
          Cloudflare&apos;s own database restore points reach back {TIME_TRAVEL_DAYS} days. A backup taken before you
          disconnect still holds your encrypted Zotero key and the records described above as they were then, and a
          restore from either the daily copy or a restore point can bring back a record deleted after it was taken,
          until the copy or point expires.
        </Item>
      </>
    ),
  },
  {
    id: 'rights',
    title: 'Your rights',
    body: (
      <p>
        Under the Data Privacy Act of 2012 of the Philippines you may ask what we hold about you, ask us to correct it,
        and ask us to delete it. You can delete your account on the Connect page, or write to either address above. You
        may also complain to the National Privacy Commission.
      </p>
    ),
  },
  {
    id: 'changes',
    title: 'Changes',
    body: <p>When this page changes, the date at the top changes with it.</p>,
  },
];

export function PrivacyPolicy() {
  return (
    <LegalPage
      path="/privacy"
      title="Privacy policy"
      lede={`${PRODUCT_NAME} lets your AI assistant work with your Zotero library. To do that we hold your sign-in, your Zotero key and a handful of small records around them, and you can have all of it removed.`}
      sections={SECTIONS}
    />
  );
}
