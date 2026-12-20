import { COOKIES, FILE_COPY_DAYS } from '~/content/legal';
import { PRODUCT_NAME } from '~/content/site';
import { LegalPage, LegalSection, WhoWeAre } from './LegalPage';

/**
 * Every statement here is held by something: the schema in `packages/core/migrations` (what is stored), `apps/auth`
 * (what is asked of Google and which cookies are set), `apps/mcp` (what is encrypted and what disconnect removes), and
 * Cloudflare's published description of its analytics beacon. `tests/legal.test.ts` reads the code behind the
 * numbers. Where the code does not say, the page does not.
 */
export function PrivacyPolicy() {
  return (
    <LegalPage
      title="Privacy policy"
      summary={`${PRODUCT_NAME} connects your Zotero library to your AI assistant. To do that it has to hold a few things about you. This page says which, why, for how long, and how to have them removed.`}
      other={{ href: '/terms', label: 'Terms of service' }}
    >
      <LegalSection title="Who this is">
        <WhoWeAre />
      </LegalSection>

      <LegalSection title="What we keep about you">
        <ul>
          <li>
            <strong>Your sign-in.</strong> You sign in with Google. We ask Google for your identifier and your email
            address, and for nothing else. We keep both. The email is shown back to you and is not used to decide who
            you are; your Google identifier is.
          </li>
          <li>
            <strong>Your Zotero key.</strong> You paste a Zotero API key so the service can reach your library. We keep
            it encrypted (AES-256-GCM, bound to your connection so it cannot be opened as someone else&apos;s). We
            decrypt it to make the requests your assistant asks for, and when you open the Connect page, to ask Zotero
            what the key can reach and show you. That answer is not stored. We also keep your Zotero user number and the
            time the key was added.
          </li>
          <li>
            <strong>Access tokens.</strong> The tokens that let your assistant call the service are kept only as one-way
            hashes, so we cannot read them back.
          </li>
          <li>
            <strong>A daily usage count.</strong> For each connection, a running total of the requests made that day,
            used to apply a daily limit. It holds no content.
          </li>
          <li>
            <strong>Your assistant&apos;s registration and its grant.</strong> To recognise your assistant when it
            returns, the service keeps what the assistant told it about itself (its name, its redirect address and any
            contact details it gave) and the grant you approved: your account number, the permissions you agreed to and
            when they expire. The grant record also carries your email address, encrypted.
          </li>
          <li>
            <strong>Copies of files.</strong> When your assistant asks for a PDF or for page images, the service keeps a
            copy in its own storage for {FILE_COPY_DAYS} days, then deletes it. The copy is filed under the library
            number, the attachment&apos;s key and the file&apos;s name.
          </li>
        </ul>
        <p>
          We do not keep a copy of your library&apos;s references, notes or collections. They are fetched from Zotero
          when your assistant asks and passed straight to it.
        </p>
      </LegalSection>

      <LegalSection title="Your AI assistant">
        <p>
          What the service returns goes to the assistant you connected, such as Claude or ChatGPT. That company handles
          it under its own privacy policy, which we do not control. Connect only an assistant you are content to share
          the relevant parts of your library with.
        </p>
      </LegalSection>

      <LegalSection title="Cookies and measurement">
        <p>We set two cookies, both only to make sign-in work. Neither is used for advertising or tracking.</p>
        <ul>
          {COOKIES.map((cookie) => (
            <li key={cookie.name}>
              <strong>
                <code>{cookie.name}</code>
              </strong>{' '}
              ({cookie.lifetime}). {cookie.purpose}
            </li>
          ))}
        </ul>
        <p>
          This site&apos;s pages are measured with Cloudflare Web Analytics, which Cloudflare adds to the page. It
          reports page views, visits, how long a page took to load and Core Web Vitals to Cloudflare each time a page
          loads and when you leave it. Cloudflare keeps the individual measurements for 7 days and then keeps only
          totals. Cloudflare publishes the detail of what it records.
        </p>
        <p>
          The page also keeps one setting in your browser&apos;s local storage: whether you turned its animation on or
          off. It never leaves your browser.
        </p>
      </LegalSection>

      <LegalSection title="Who else handles this data">
        <ul>
          <li>
            <strong>Cloudflare</strong> hosts the service, stores its data and keeps the request logs and traces that a
            hosting provider keeps, such as IP addresses. The addresses of the requests the service makes to Zotero can
            appear in them, and those can contain search text and item identifiers.
          </li>
          <li>
            <strong>Google</strong> signs you in. Its handling of your account is covered by its own policy.
          </li>
          <li>
            <strong>Zotero</strong> receives the requests we make to its API with your key, and returns your library
            data.
          </li>
          <li>
            <strong>A page-rendering service we run</strong> receives a PDF when your assistant asks for page images,
            and returns pictures of its pages.
          </li>
        </ul>
        <p>We do not sell your data and we do not use it for advertising.</p>
      </LegalSection>

      <LegalSection title="Keeping it, and removing it">
        <ul>
          <li>
            <strong>Disconnect.</strong> The Connect page has a disconnect button. It deletes your stored Zotero key
            straight away. You can also revoke the key from your Zotero account at any time, which stops it working
            wherever it is held.
          </li>
          <li>
            <strong>Copies of files</strong> are deleted {FILE_COPY_DAYS} days after they were made, including after you
            disconnect.
          </li>
          <li>
            <strong>Your account record.</strong> Disconnecting does not remove your Google identifier, your email or
            your usage counts. To have them deleted, write to the address above and we will delete them.
          </li>
        </ul>
      </LegalSection>

      <LegalSection title="Your rights">
        <p>
          Under the Data Privacy Act of 2012 of the Philippines you may ask what we hold about you, ask us to correct
          it, and ask us to delete it. Write to the address above. You may also complain to the National Privacy
          Commission.
        </p>
      </LegalSection>

      <LegalSection title="Changes">
        <p>When this page changes, the date at the top changes with it.</p>
      </LegalSection>
    </LegalPage>
  );
}
