import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { longDate } from '~/components/LegalPage';
import { PrivacyPolicy } from '~/components/PrivacyPolicy';
import { Colophon, Submit } from '~/components/Submit';
import { TermsOfService } from '~/components/TermsOfService';
import {
  ACCOUNT_DELETION_DAYS,
  BACKUP_DAYS,
  CONTACT_EMAILS,
  COOKIES,
  FILE_COPY_DAYS,
  GOVERNING_LAW,
  LAST_UPDATED,
  openFacts,
  TIME_TRAVEL_DAYS,
  UNSET,
} from '~/content/legal';

/** A file elsewhere in the repository, as text. The pages state facts those files establish, so the test reads them. */
const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${relative}`, import.meta.url)), 'utf8');

/** What a reader sees: tags gone, the few entities React writes decoded, white space collapsed. */
function textOf(markup: string): string {
  return markup
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

const privacy = textOf(renderToStaticMarkup(<PrivacyPolicy />));
const terms = textOf(renderToStaticMarkup(<TermsOfService />));

const ready = { operator: 'A. Person', contacts: ['a@example.com'], expiryEnforced: true, backupExpiryEnforced: true };

describe('the privacy policy states what the code stores', () => {
  const schema = readdirSync(fileURLToPath(new URL('../../../packages/core/migrations/', import.meta.url)))
    .filter((name) => name.endsWith('.sql'))
    .map((name) => read(`packages/core/migrations/${name}`))
    .join('\n');
  // A rebuild migration creates its replacement as `<table>_new` and renames it; that is not a table the database keeps.
  const tables = [...schema.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/g)]
    .map((match) => match[1] ?? '')
    .filter((name) => !name.endsWith('_new'))
    .sort();

  it('covers every table the database has, and so must be revisited when a new one appears', () => {
    // The page says nothing of a stored library, a message or a document because none of these tables holds one.
    // A new table fails here until someone has read it against the policy.
    expect(tables).toEqual([
      'accounts',
      'audit_events',
      'connect_sessions',
      'connect_states',
      'donation_codes',
      'donation_events',
      'donation_invoices',
      'email_consent',
      'email_log',
      'email_unsubscribe_tokens',
      'file_links',
      'kofi_donations',
      'tenant_admissions',
      'tenant_tokens',
      'tenants',
      'usage_daily',
      'usage_notices',
      'usage_rate',
      'zotero_credentials',
    ]);
  });

  it('says the Zotero key is encrypted the way the crypto module says it is', () => {
    expect(read('packages/core/src/crypto.ts')).toContain('AES-256-GCM');
    expect(privacy).toContain('AES-256-GCM');
  });

  it('asks Google for the identifier and the email, and the code asks for exactly that', () => {
    expect(read('apps/auth/src/google.ts')).toContain("'openid email'");
    expect(privacy).toMatch(/identifier and your email/);
  });

  it('names the two cookies with the lifetimes the authorization Worker sets', () => {
    const session = read('apps/auth/src/session.ts');
    for (const cookie of COOKIES) {
      expect(session).toContain(`'${cookie.name}'`);
      expect(privacy).toContain(cookie.name);
      expect(privacy).toContain(cookie.lifetime);
    }
    // The seconds in the source are a product of integers (`30 * 24 * 60 * 60`); the page must carry the same number.
    const secondsIn = (constant: string) => {
      const factors = session.match(new RegExp(`${constant} = (\\d+(?: \\* \\d+)*);`))?.[1];
      return factors === undefined
        ? Number.NaN
        : factors.split(' * ').reduce((product, factor) => product * Number(factor), 1);
    };
    expect(COOKIES.map((cookie) => cookie.lifetimeSeconds)).toEqual([
      secondsIn('CONNECT_SESSION_MAX_SECONDS'),
      secondsIn('CONNECT_STATE_TTL_SECONDS'),
    ]);
    // The session also ends after a stretch without use; the page says that number too, from the same source.
    expect(COOKIES[0]?.idleSeconds).toBe(secondsIn('CONNECT_SESSION_IDLE_SECONDS'));
    expect(privacy).toContain('30 days after you last use it');
  });

  it('says where the session record lives and that the database copy is filed under a hash, as the code does', () => {
    const session = read('apps/auth/src/session.ts');
    // The D1 key is the hash of the id; the KV key is the id itself, which is why the page says "in our database".
    expect(session).toContain('encodeBase64url(await hashTokenBytes(id))');
    expect(session).toContain('connect_sessions');
    expect(read('packages/core/migrations/0009_connect_sessions.sql')).toContain('id_hash TEXT PRIMARY KEY');
    expect(privacy).toContain('filed under a one-way hash of that identifier');
    expect(privacy).toContain('kept in two places of ours');
    expect(privacy).toContain('for ten minutes at most');
  });

  it('says how long a download link lives and that disconnect deletes it, as the code does', () => {
    expect(read('packages/core/src/filelinks.ts')).toContain('FILE_LINK_TTL_MS = 10 * 60 * 1000');
    // Renumbered from 0011 under issue #97, which is also why this one is replay-safe.
    expect(read('packages/core/migrations/0015_file_links.sql')).toContain('CREATE TABLE IF NOT EXISTS file_links');
    expect(read('apps/mcp/src/connect.ts')).toContain('deleteForTenant');
    expect(privacy).toContain('ten minutes after it was made');
    expect(privacy).toContain('Disconnecting your key deletes your links');
  });

  it('says what an access token record holds and how many there can be, as the code does', () => {
    expect(read('packages/core/src/tenants.ts')).toContain('ACCESS_TOKEN_LIMIT = 5');
    expect(read('packages/core/migrations/0010_access_tokens.sql')).toContain('last_used_at');
    expect(read('apps/mcp/src/connect.ts')).toContain('deleteAccessTokens');
    expect(privacy).toContain('You can hold up to five.');
    expect(privacy).toContain('disconnecting your key deletes them all');
    expect(privacy).toContain('a one-way hash of it, the label you gave it');
  });

  it('says disconnect removes the key and nothing else, and that is all disconnect does', () => {
    const connect = read('apps/mcp/src/connect.ts');
    expect(connect).toContain('DELETE FROM zotero_credentials');
    expect(connect).not.toMatch(/DELETE FROM (accounts|tenants|usage_daily|tenant_tokens)/);
    expect(privacy).toMatch(/Disconnecting does not remove your Google identifier, your email or your usage counts/);
  });

  it('counts usage only where the Worker consumes it, and the schema stores a weight, not content', () => {
    expect(read('apps/mcp/src/principal.ts')).toContain('consumeUsage(');
    expect(read('packages/core/src/tenants.ts')).toMatch(/INSERT INTO usage_daily \(tenant_id, day, weight\)/);
  });

  it('encrypts the key before it is stored, with the tenant bound in, and never writes the plaintext', () => {
    const connect = read('apps/mcp/src/connect.ts');
    expect(connect).toMatch(/encryptKey\(\{[^}]*plaintext[^}]*tenantId[^}]*\}\)/s);
    const insert = connect.slice(
      connect.indexOf('SQL.insertCredential'),
      connect.indexOf('SQL.insertCredential') + 260,
    );
    expect(insert).toContain('encrypted.ciphertext');
    expect(insert).not.toMatch(/plaintext|\bkey\b/);
    expect(read('packages/core/src/crypto.ts')).toMatch(/\[domain, tenantId, keyVersion\]|tenantId/);
  });

  it('says the permissions Zotero reported are kept beside the key, in the column the schema and the connect route write', () => {
    expect(read('packages/core/migrations/0005_credential_permissions.sql')).toContain(
      'ALTER TABLE zotero_credentials ADD COLUMN permissions TEXT',
    );
    expect(read('packages/core/src/tenants.ts')).toMatch(/UPDATE zotero_credentials\s+SET permissions = \?/);
    expect(read('apps/mcp/src/connect.ts')).toMatch(
      /SQL\.setCredentialPermissions\)\.bind\(JSON\.stringify\(permissions\)/,
    );
    expect(privacy).toContain('the permissions Zotero reported for the key when you added it');
    expect(privacy).toContain('what it can read and write');
    // Only the live check is denied, and the old blanket denial is gone.
    expect(privacy).toContain('That live check is not stored.');
    expect(privacy).not.toContain('That answer is not stored');
    // Disconnect deletes the whole row, so the permissions go with the key.
    expect(read('apps/mcp/src/connect.ts')).toContain('DELETE FROM zotero_credentials WHERE tenant_id = ?');
    expect(privacy).toContain('disconnecting deletes them with it');
  });

  it('says what is sent to PayPal, which is what the invoice payload carries', () => {
    const donations = read('packages/core/src/donations.ts');
    const payload = donations.slice(donations.indexOf('export function donationInvoice'));
    // The email goes in as the recipient's billing address, the tenant id as the reference and the memo.
    expect(payload).toContain('primary_recipients: [{ billing_info: { email_address: input.email } }]');
    expect(payload).toMatch(/const reference = `\$\{TENANT_REFERENCE_PREFIX\}\$\{input\.tenantId\}`/);
    expect(payload).toMatch(/reference,\s+memo: reference,/);
    // The email is the account's, and PayPal is asked to send the invoice to the recipient.
    expect(read('apps/mcp/src/connect.ts')).toContain('SELECT email FROM accounts WHERE id = ?');
    expect(read('apps/mcp/src/paypal.ts')).toContain('send_to_recipient: true');
    expect(privacy).toContain(
      'we send PayPal the email address you signed in with and an internal connection identifier',
    );
    expect(privacy).toContain('PayPal emails the invoice to that address');
  });

  it('says what a donation record and a redeem code keep, as the schema does (#154)', () => {
    const codes = read('packages/core/migrations/0022_donation_codes.sql');
    for (const column of ['code_hash', 'amount', 'created_at', 'redeemed_at', 'redeemed_tenant_id']) {
      expect(codes).toContain(column);
    }
    // The invoice statuses the page names are the CHECK list the schema enforces.
    expect(read('packages/core/migrations/0018_donation_invoices_currency_and_state.sql')).toContain(
      "status IN ('pending', 'paid', 'reversed', 'cancelled')",
    );
    expect(privacy).toContain('whether it was paid, reversed or cancelled');
    expect(privacy).toContain('a one-way hash of the code');
    expect(privacy).toContain('when and which connection spent it');
    expect(privacy).toContain('the code itself is not kept');
    // The audit row's event_id is PayPal's and NULL for a code redemption; the actor is the account
    // that spent the code, and its stamp is the arrival, the spend or the link.
    expect(privacy).toContain("PayPal's event identifier when PayPal handled the payment");
    expect(privacy).toContain('its amount and when it arrived, was spent or was linked');
    expect(privacy).toContain('the account that spent a redeem code');
  });

  it('says what a Ko-fi payment keeps and claims, as the schema does (#278, #288)', () => {
    const kofi = read('packages/core/migrations/0023_kofi_donations.sql');
    for (const column of [
      'kofi_transaction_id',
      'message_id',
      'amount',
      'currency',
      'email',
      'from_name',
      'received_at',
      'outcome',
    ]) {
      expect(kofi).toContain(column);
    }
    // The claim columns: which connection a Ko-fi donation was linked to, and when it was linked.
    const claims = read('packages/core/migrations/0024_kofi_donation_claims.sql');
    for (const column of ['claimed_at', 'claimed_tenant_id']) {
      expect(claims).toContain(column);
    }
    // The guards that make a claim once-only: the partial index, and the pending+unclaimed predicate every statement carries.
    expect(claims).toContain('idx_kofi_donations_unclaimed_email');
    expect(claims).toContain('WHERE claimed_at IS NULL');
    expect(read('packages/core/src/kofi-donations.ts')).toContain("outcome = 'pending' AND claimed_at IS NULL");
    // A payment that grants nothing keeps no address: the writer stores email and name only for a qualifying donation.
    expect(read('apps/mcp/src/kofi.ts')).toContain("outcome: 'ignored:type'");
    // The universal sentence is scoped to the rails that record currency and arrival; the operator rail does not.
    expect(privacy).toContain(
      'A donation paid through PayPal or Ko-fi is recorded with its amount, its currency and when it arrived.',
    );
    expect(privacy).toContain("PayPal's identifiers for the invoice and the event");
    expect(privacy).toContain("A donation made through Ko-fi keeps the payment's own reference, its amount and");
    expect(privacy).toContain(
      "currency, when it arrived and what we did with it, with the supporter's display name and, if they chose",
    );
    expect(privacy).toContain('so we can send the redeem code by email');
    expect(privacy).toContain('entering that code on the dashboard links the donation to your account');
    expect(privacy).toContain('Once it is linked, we also keep when it was linked');
    expect(privacy).toContain('or when you write to us about a Ko-fi payment made without an account');
    // The Mailjet code mail stays gone; the code reaches the donor through the n8n claim notice.
    expect(privacy).not.toContain('A redeem code bought through Ko-fi is sent the same way');
    expect(read('packages/core/src/mail.ts')).not.toContain('donation-code');
    expect(privacy).toContain('handles a donation made through its site.');
    expect(terms).toContain('Ko-fi handles a payment made through its site under its own');
    expect(terms).toContain(
      'from the day a Ko-fi donation is linked to your account or from the day a redeem code is spent',
    );
  });

  it('says what is sent to the mailer, which is what the request payload carries (#134)', () => {
    const mail = read('packages/core/src/mail.ts');
    expect(mail).toContain("'https://api.mailjet.com/v3.1/send'");
    // The address goes in as the only recipient, and the sender is the role address Mailjet validated.
    expect(mail).toContain('To: [{ Email: input.to }]');
    expect(mail).toContain("Email: 'notices@eisora.syn-forge.com'");
    expect(privacy).toContain('Messages about your account go through Mailjet');
    expect(privacy).toContain('which receives your email address to deliver them and nothing else');
    // The first sentence of that section is true because of two call sites (#247): the Connect routes send
    // a mail for each key added and each key removed, keyed on the audit row's id and not on a literal.
    const connect = read('apps/mcp/src/connect.ts');
    // Anchored on each call's own object literal, so a comment that quotes the key cannot satisfy it.
    expect(connect).toMatch(
      /template: 'key-added',\s+vars: \{ endpoint: env\.MCP_RESOURCE \},\s+idempotencyKey: `key-added:\$\{auditId\}`,/,
    );
    expect(connect).toMatch(/template: 'key-removed',\s+vars: \{\},\s+idempotencyKey: `key-removed:\$\{auditId\}`,/);
    // And the same for access tokens (#248): one send after the row is stored, one after the caller's own row is
    // deleted, keyed on the token's public id. The label comes from the stored row, never the request body.
    expect(connect).toMatch(
      /template: 'token-created',\s+vars: \{ label: created\.label \},\s+idempotencyKey: `token-created:\$\{created\.id\}`,/,
    );
    expect(connect).toMatch(/template: 'token-revoked',\s+vars: \{\},\s+idempotencyKey: `token-revoked:\$\{id\}`,/);
    expect(privacy).toContain(
      'We send a message each time a Zotero key is connected or removed, and each time an access token is created or revoked.',
    );
    expect(privacy).toContain('A message about a token names the label you gave it and never the token itself.');
    expect(privacy).toContain('what the assistant can now do, what is stored and how to disconnect');
    expect(privacy).toContain('what was deleted and how to connect again');
    expect(privacy).toContain(
      'Mailjet delivers the messages we send you. It receives your email address for that delivery',
    );
  });

  it('names the welcome and the farewell, which the sign-in and the deletion request send (#336)', () => {
    expect(read('apps/auth/src/welcome.ts')).toMatch(/idempotencyKey: `welcome:\$\{accountId\}`/);
    expect(read('apps/auth/src/connect.ts')).toContain('await sendWelcome(env, account,');
    expect(privacy).toContain(
      'The first time you sign in we send a welcome, with the steps to connect your library and the address to give your assistant.',
    );
    expect(read('apps/mcp/src/connect.ts')).toMatch(
      /template: 'farewell',\s+vars: \{ deletedOn: [^}]+\},\s+idempotencyKey: `farewell:\$\{state\.requestedAt\}`,/,
    );
    expect(privacy).toContain(
      'When you ask us to delete your account we send a farewell, which says when the account will be deleted, what is kept without your name and how to cancel.',
    );
  });

  it('says what the send log keeps, which is what its columns hold (#134)', () => {
    const migration = read('packages/core/migrations/0021_email_log.sql');
    for (const column of ['tenant_id', 'template', 'idempotency_key', 'recipient', 'status', 'provider_message_id']) {
      expect(migration).toContain(column);
    }
    // One row per intent, and the unique index is the mutex: that is what the sentence rests on.
    expect(migration).toMatch(/CREATE UNIQUE INDEX \w+ ON email_log\(tenant_id, template, idempotency_key\)/);
    expect(read('packages/core/src/email-log.ts')).toContain('ON CONFLICT');
    // The page says the row is identifiers and an outcome, so the DDL must have no room for content.
    // The comments above it may name what it must not hold; only the statements are checked.
    const ddl = migration
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n');
    expect(ddl).not.toMatch(/\b(subject|body|html|text_part|vars)\b/i);
    expect(privacy).toContain(
      'We keep a record of each message we send: which message, which address, what Mailjet answered and when',
    );
    expect(privacy).toContain('so the same message can never be sent twice');
    expect(privacy).toContain('or the record of the messages we sent you');
  });

  it('says what a consent decision and a removal link keep, as the schema does (#136)', () => {
    const consent = read('packages/core/migrations/0027_email_consent.sql');
    for (const column of ['address', 'mail_class', 'decision', 'decided_at', 'shown_text']) {
      expect(consent).toContain(column);
    }
    for (const column of ['token_hash', 'mail_class', 'created_at']) {
      expect(consent).toContain(column);
    }
    // The decision is per address and class, and the token is stored only as its hash.
    expect(read('packages/core/src/email-consent.ts')).toContain('canonicalMailAddress');
    expect(read('apps/mcp/src/email-unsubscribe.ts')).toContain('unsubscribeTokenHash');
    expect(privacy).toContain('we keep that decision against your email address');
    expect(privacy).toContain(
      'and the kind of message, with when you made it and the exact words you were shown at the time',
    );
    expect(privacy).toContain('We do not send those messages without that record');
    expect(privacy).toContain('without signing in');
    expect(privacy).toContain('we keep a one-way hash of it');
    expect(privacy).toContain('the address and the kind of message it can end');
    expect(privacy).toContain('the record of your email choices and the removal links for them');
  });

  it('runs the gate before every deploy, by hand or from CI', () => {
    expect(read('apps/landing/package.json')).toMatch(
      /"deploy":\s*"bun scripts\/legalReady\.ts && vite build && wrangler deploy"/,
    );
    expect(read('apps/landing/scripts/legalReady.ts')).toContain('unsetFields()');
  });

  it('keeps copies of files in the bucket the Worker binds, and states the number of days once, from the constant', () => {
    expect(read('apps/mcp/wrangler.jsonc')).toContain('PDF_BUCKET');
    expect(privacy.match(new RegExp(`${FILE_COPY_DAYS} days`, 'g'))?.length).toBeGreaterThanOrEqual(2);
  });

  it('names the backup retention and the Time Travel window, and what a restore can bring back, as the backups doc records them', () => {
    const backups = read('packages/core/docs/13-backups.md');
    // The bucket's lifecycle rule lives in Cloudflare, not here: the doc records the rule that was set and read back.
    expect(backups).toContain('expire-old-dumps');
    expect(backups).toContain(`--expire-days ${BACKUP_DAYS}`);
    expect(backups).toContain(`${TIME_TRAVEL_DAYS} days on the Workers Free plan`);
    expect(privacy).toContain(`taken every day and kept in our private storage for ${BACKUP_DAYS} days`);
    expect(privacy).toContain(`restore points reach back ${TIME_TRAVEL_DAYS} days`);
    expect(privacy).toContain(
      'a restore from either the daily copy or a restore point can bring back a record deleted after it was taken',
    );
  });

  it("is run by the owner: the renderer it names is on the owner's own host", () => {
    expect(read('apps/mcp/wrangler.jsonc')).toContain('https://pdf-render.yashindo.syn-forge.com');
    expect(privacy).toContain('page-rendering service we run');
  });

  it('says how account deletion works, as the deletion code and migration do (#324)', () => {
    const repository = read('packages/core/src/account-deletion.ts');
    const migration = read('packages/core/migrations/0028_account_deletion.sql');
    expect(repository).toContain('ACCOUNT_DELETION_GRACE_DAYS = 7');
    expect(ACCOUNT_DELETION_DAYS).toBe(7);
    for (const column of ['deletion_requested_at', 'deletion_scheduled_for']) expect(migration).toContain(column);
    expect(migration).toContain('connect_sessions');
    expect(migration).toContain('pending');
    // The placeholder is one random deleted-user-<hex> value per account; both pages name its prefix.
    expect(repository).toContain('deleted-user-');
    expect(privacy).toContain(`a ${ACCOUNT_DELETION_DAYS}-day grace period`);
    expect(privacy).toContain('Cancel deletion');
    expect(privacy).toContain('placeholder beginning deleted-user-');
    expect(privacy).toContain('Unspent redeem codes keep their capacity.');
    expect(terms).toContain(`schedules deletion for ${ACCOUNT_DELETION_DAYS} days later`);
    expect(terms).toContain('Cancel deletion');
    expect(terms).toContain('deleted-user- placeholder');
    // The request refuses every other Connect route while pending, and the cron runs the purge.
    expect(read('apps/mcp/src/connect.ts')).toContain("'/connect/account/deletion'");
    expect(read('apps/mcp/src/index.ts')).toContain('purgeDueAccountDeletions');
    expect(read('apps/mcp/src/account-deletion.ts')).toContain('deleteTenantCopies');
    // The audit log rows survive the tenant delete, which is why migration 0028 rebuilds the table without its FK.
    expect(read('packages/core/migrations/0028_account_deletion.sql')).toMatch(/CREATE TABLE audit_events_new/);
  });
});

describe('the terms promise only what the product does', () => {
  it('names no price, currency or limit, because none has been decided', () => {
    expect(terms).not.toMatch(/[$€£₱]|\bper (month|year|day)\b|\b\d+\s*(requests|calls|GB|MB)\b/i);
  });

  it('never says Zotero has agreed to anything', () => {
    expect(terms).not.toMatch(/\b(endorsed|approved|authori[sz]ed|licensed|partner(ed)?)\s+(by|with)\s+Zotero/i);
    expect(terms).toContain('is not affiliated with Zotero');
  });

  it('is governed by the law the owner chose', () => {
    expect(GOVERNING_LAW).toBe('the Republic of the Philippines');
    expect(terms).toContain(`governed by the laws of ${GOVERNING_LAW}`);
  });

  it('describes a donation as voluntary and not refundable, for as long as the code runs it', () => {
    // The duration is a constant in core; the sentence is prose here, so the prose is read against the constant.
    const days = Number(read('packages/core/src/tenants.ts').match(/BOOST_DURATION_DAYS = (\d+)/)?.[1]);
    const words = { 14: 'fourteen', 30: 'thirty', 60: 'sixty' } as const;
    expect(words[days as keyof typeof words]).toBeDefined();
    expect(terms).toContain(`${words[days as keyof typeof words]} days`);
    expect(terms).toMatch(/donation is voluntary/i);
    expect(terms).toMatch(/not a payment for the service/i);
    expect(terms).toMatch(/not refundable/i);
    expect(terms).toMatch(/does not change who is allowed to connect/i);
    // A code's boost runs from the day it is spent, which is the instant the redeem route passes.
    expect(read('apps/mcp/src/connect.ts')).toContain('redeem(codeHash, tenant.id, accountId, Date.now())');
    expect(terms).toContain('or from the day a redeem code is spent');
    expect(terms).toContain('A redeem code can be spent once, and a Ko-fi donation can be linked to one account only.');
    expect(terms).toContain('Ko-fi handles a payment made through its site under its own');
    // A refund is recorded and the boost it paid for is not cut short.
    expect(read('apps/mcp/src/donations.ts')).toMatch(/donation_refunded/);
    expect(read('apps/mcp/docs/12-donations.md')).toMatch(/a refund is recorded and never\s+shortens it/i);
  });

  it('describes the delete safeguard the Worker enforces', () => {
    expect(read('packages/mcp-core/AGENTS.md')).toMatch(
      /require a `confirm` argument that must match the target exactly/,
    );
    expect(terms).toContain('refuses a permanent delete unless the request names the exact item');
  });
});

describe('both pages', () => {
  it('carry the date the text last changed, spelled the same on both', () => {
    expect(longDate('2026-12-21')).toBe('21 December 2026');
    expect(privacy).toContain(`Last updated ${longDate(LAST_UPDATED)}`);
    expect(terms).toContain(`Last updated ${longDate(LAST_UPDATED)}`);
  });

  // The pages promise the date changes when the text does. Git knows when the text changed, so the test asks it. A
  // shallow clone (CI's default checkout) gives every file the one commit's date, which proves nothing, so it skips.
  const gitIn = (...args: string[]) =>
    execFileSync('git', args, { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' }).trim();
  const history = (() => {
    try {
      return gitIn('rev-parse', '--is-shallow-repository') === 'false';
    } catch {
      return false;
    }
  })();
  const sources = [
    'apps/landing/src/components/PrivacyPolicy.tsx',
    'apps/landing/src/components/TermsOfService.tsx',
    'apps/landing/src/content/legal.ts',
  ];

  it.skipIf(!history).each(sources)('have no commit later than LAST_UPDATED: %s', (file) => {
    const committed = gitIn('log', '-1', '--format=%ad', '--date=short', '--', `../../${file}`);
    // An uncommitted or untracked file has no date yet; the commit that adds it is checked once it exists.
    if (committed === '') return;
    expect(committed <= LAST_UPDATED, `${file} last changed ${committed}, after LAST_UPDATED ${LAST_UPDATED}`).toBe(
      true,
    );
  });

  it.skipIf(history)('cannot check LAST_UPDATED against commit dates without full git history', () => {
    console.warn('legal date check skipped: git history is shallow or unavailable');
  });

  it('link to each other and back to the page, as plain anchors that work without script', () => {
    const privacyMarkup = renderToStaticMarkup(<PrivacyPolicy />);
    const termsMarkup = renderToStaticMarkup(<TermsOfService />);
    expect(privacyMarkup).toContain('href="/terms"');
    expect(termsMarkup).toContain('href="/privacy"');
    for (const markup of [privacyMarkup, termsMarkup]) expect(markup).toContain('href="/"');
  });

  it('are linked from the footer of the landing page', () => {
    const footer = renderToStaticMarkup(<Colophon />);
    expect(footer).toContain('href="/privacy"');
    expect(footer).toContain('href="/terms"');
    expect(footer).toContain(`href="mailto:${CONTACT_EMAILS[0]}"`);
    expect(footer).toContain('Email support:');
    expect(footer).toContain(`aria-label="Email support at ${CONTACT_EMAILS[0]}"`);
  });

  it('state the two disclosures in the footer only, never again in the closing section', () => {
    const footer = renderToStaticMarkup(<Colophon />);
    expect(footer).toContain('is not affiliated with Zotero');
    expect(footer).toContain('in the demos is made up');
    const closing = renderToStaticMarkup(<Submit />);
    expect(closing).not.toMatch(/affiliat|endorsed|unofficial|invented|made up/i);
    // The closing section still carries the facts that are not disclosures.
    expect(closing).toContain('open to anyone with a Google account and a Zotero key');
    expect(closing).toContain('There is no charge for using it.');
  });

  it('name the operator and the contact the same way', () => {
    expect(privacy).toMatch(/is operated by .+\. Write to /);
    expect(terms).toMatch(/is operated by .+\. Write to /);
  });
});

describe('the deploy gate', () => {
  it('opens only when the operator, the contact and both expiries are all settled', () => {
    expect(openFacts(ready)).toEqual([]);
  });

  it.each([
    ['an operator left at the placeholder', { ...ready, operator: UNSET }, ['OPERATOR_NAME']],
    ['a blank operator', { ...ready, operator: '   ' }, ['OPERATOR_NAME']],
    ['a contact left at the placeholder', { ...ready, contacts: [UNSET] }, ['CONTACT_EMAILS']],
    ['one good contact and one placeholder', { ...ready, contacts: ['a@example.com', UNSET] }, ['CONTACT_EMAILS']],
    ['no contact at all', { ...ready, contacts: [] }, ['CONTACT_EMAILS']],
    ['a file expiry nothing enforces', { ...ready, expiryEnforced: false }, ['FILE_EXPIRY_ENFORCED']],
    ['a backup expiry nothing enforces', { ...ready, backupExpiryEnforced: false }, ['BACKUP_EXPIRY_ENFORCED']],
    [
      'all four open',
      { operator: UNSET, contacts: [UNSET], expiryEnforced: false, backupExpiryEnforced: false },
      ['OPERATOR_NAME', 'CONTACT_EMAILS', 'FILE_EXPIRY_ENFORCED', 'BACKUP_EXPIRY_ENFORCED'],
    ],
  ])('stays shut for %s', (_label, facts, expected) => {
    expect(openFacts(facts)).toEqual(expected);
  });

  it('is the gate the deploy job runs, before it publishes', () => {
    const workflow = read('.github/workflows/landing.yml');
    const gate = workflow.indexOf('check:legal');
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(workflow.indexOf('bun run --cwd apps/landing deploy'));
    expect(read('apps/landing/package.json')).toContain('"check:legal"');
  });

  it('is not part of `check`, so work that has nothing to do with these pages is not blocked by them', () => {
    expect(read('apps/landing/package.json')).toMatch(/"check": "bun run typecheck && bun run lint && bun run test"/);
  });
});

describe('the sentences a mutation once changed without a test noticing', () => {
  const pinned: ReadonlyArray<readonly [string, string, string]> = [
    ['privacy', 'asks Google for nothing beyond the id and email', 'and for nothing else'],
    ['privacy', 'the email is not what identifies you', 'not used to decide who'],
    ['privacy', 'tokens are unreadable', 'so we cannot read them back'],
    ['privacy', 'no library content is kept', 'We do not keep a copy'],
    ['privacy', 'disconnect deletes the key', 'It deletes your stored Zotero key'],
    ['privacy', 'there is a disconnect button', 'has a disconnect button'],
    ['privacy', 'a usage count exists and holds no content', 'a running total of the requests made that day'],
    ['privacy', 'a redeem code is stored only as a hash', 'a one-way hash of the code'],
    [
      'terms',
      'a redeem code is spent once',
      'A redeem code can be spent once, and a Ko-fi donation can be linked to one account only.',
    ],
    ['terms', 'the trash is reversible', 'the trash can be undone'],
    [
      'terms',
      'the service is open to anyone with a Google account',
      'open to anyone with a Google account and a Zotero key',
    ],
  ];
  it.each(pinned)('%s page keeps: %s', (page, _why, fragment) => {
    const text = (page === 'privacy' ? privacy : terms).replace(/\s+/g, ' ');
    expect(text).toContain(fragment);
  });
});

describe('the pages are read, not scanned: structure and prose', () => {
  const documents = [
    ['privacy', '/privacy', renderToStaticMarkup(<PrivacyPolicy />)],
    ['terms', '/terms', renderToStaticMarkup(<TermsOfService />)],
  ] as const;
  const articleOf = (markup: string) => markup.slice(markup.indexOf('<article'), markup.indexOf('</article>'));

  it.each(documents)('%s: the text is prose, with no bullet list in it', (_name, _path, markup) => {
    expect(articleOf(markup)).not.toMatch(/<(ul|ol|li)[\s>]/);
  });

  it.each(documents)(
    '%s: every contents link leads to a section, and every section has one',
    (_name, _path, markup) => {
      const contents = markup.slice(
        markup.indexOf('aria-label="On this page"'),
        markup.indexOf('</nav>', markup.indexOf('aria-label="On this page"')),
      );
      const linked = [...contents.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]);
      const sections = [...articleOf(markup).matchAll(/<section id="([^"]+)"/g)].map((match) => match[1]);
      expect(linked.length).toBeGreaterThan(5);
      expect(linked).toEqual(sections);
      for (const id of sections) expect(markup).toContain(`id="${id}-title"`);
    },
  );

  it.each(documents)(
    '%s: the contents are written on the paper the 3D scene hangs its rollers from, and nowhere else',
    (_name, _path, markup) => {
      // The scene finds the paper by this attribute (src/three/contract.ts). If it moved off the contents nav, the
      // rollers would be drawn around nothing, or around the wrong rectangle.
      expect(markup.match(/data-contract-scroll/g)).toHaveLength(1);
      const tag = markup.slice(
        markup.lastIndexOf('<nav', markup.indexOf('data-contract-scroll')),
        markup.indexOf('data-contract-scroll'),
      );
      expect(tag).toContain('<nav');
      expect(
        markup.slice(
          markup.indexOf('data-contract-scroll'),
          markup.indexOf('</nav>', markup.indexOf('data-contract-scroll')),
        ),
      ).toContain('href="#');
    },
  );

  it.each(documents)('%s: the contents are set in the reading face, not the pen face', (_name, _path, markup) => {
    const start = markup.indexOf('data-contract-scroll');
    const contents = markup.slice(start, markup.indexOf('</nav>', start));
    expect(contents).toContain('font-serif');
    expect(contents).not.toContain('font-pen');
  });

  it('moves the paper of the contents scroll with the reader, by whole tiles and with no repeating line', () => {
    const css = readFileSync(fileURLToPath(new URL('../src/styles/app.css', import.meta.url)), 'utf8');
    const block = css.slice(css.indexOf('.contents-scroll {'), css.indexOf('}', css.indexOf('.contents-scroll {')));
    // Exactly one moving layer: the parchment tile. The shading that holds the paper in place never shifts.
    const moving = [...block.matchAll(/0 calc\(var\(--read\) \* (\d+)px\)/g)].map((match) => Number(match[1]));
    expect(moving).toHaveLength(1);
    // It travels a whole number of its own tiles, or it would jump when the tile wraps.
    const tile = Number(/(\d+)px (\d+)px,/.exec(block)?.[1]);
    expect(tile).toBeGreaterThan(300);
    expect((moving[0] as number) % tile).toBe(0);
    // No repeating line masquerading as a fold: a striped layer would read as streaks, not paper.
    expect(block).not.toContain('repeating-linear-gradient');
  });

  it.each(documents)(
    '%s: one h1, and the open document is the one tab marked as the current page',
    (_name, path, markup) => {
      expect(markup.match(/<h1[\s>]/g)).toHaveLength(1);
      const current = [...markup.matchAll(/<a href="([^"]+)" aria-current="page"/g)].map((match) => match[1]);
      expect(current).toEqual([path]);
    },
  );

  it.each(documents)(
    '%s: the highlighter marks one to three sentences, never the whole page',
    (_name, _path, markup) => {
      const marks = markup.match(/<mark class="marker/g)?.length ?? 0;
      expect(marks).toBeGreaterThanOrEqual(1);
      expect(marks).toBeLessThanOrEqual(3);
    },
  );

  it('highlights the sentences a reader must not miss', () => {
    expect(renderToStaticMarkup(<PrivacyPolicy />)).toMatch(/<mark[^>]*>We do not sell your data/);
    expect(renderToStaticMarkup(<TermsOfService />)).toMatch(/<mark[^>]*>Keep your own backups/);
  });

  it.each(documents)(
    '%s: carries the unrolling contract, anchored to the sheet it stands beside',
    (_name, _path, markup) => {
      expect(markup).toContain('data-paper-stack="pending"');
      expect(markup).toContain('data-scene="contract"');
      expect(markup.match(/<article data-contract-anchor/g)).toHaveLength(1);
      expect(markup).not.toContain('data-beat');
    },
  );
});
