/**
 * The per-address decision about non-transactional email, and the removal-link hashes behind it
 * (issue #136, migrations `0027_email_consent.sql`).
 *
 * `mail_class` is a closed vocabulary: `service` messages are transactional (they answer something
 * the recipient did, or a fact about their own account), and `marketing` messages are not. Only a
 * class that is not `service` has a consent record; the record belongs to an address, not a tenant,
 * because leaving a list is per address, and the address arrives with Google sign-in.
 *
 * A decision carries the instant it was made and the exact wording shown when it was made. A
 * checkbox whose text nobody stored is not a record, so `shownText` is required and the schema
 * refuses an empty one. The repository reads no clock and no `env`; every instant and address is an
 * argument, like the rest of this package.
 *
 * A removal link is an opaque random token (`zmcpu_` plus 256 random bits). Only its SHA-256 is
 * stored, beside the address and class it ends. The token itself is never stored, logged or returned
 * by the repository; it exists only in the message footer that carries the link.
 *
 * Every statement is a constant with `?` placeholders and values arrive only through `bind()`.
 * `EMAIL_CONSENT_SQL` is exported so the injection test reads the exact strings the module sends.
 */

/** The message classes. See `docs/09-email-classes.md`; `service` is transactional, `marketing` is not. */
export type MailClass = 'service' | 'marketing';

/** The non-transactional classes that carry a consent record, a footer and a removal link. */
export type ConsentClass = Exclude<MailClass, 'service'>;

/** The closed vocabulary in `email_consent.mail_class`; a new class is a new migration. */
export const CONSENT_CLASSES: readonly ConsentClass[] = ['marketing'];

export type ConsentDecision = 'granted' | 'withdrawn';

/**
 * The page text a removal link shows before the button is pressed. It is what was shown when a
 * withdrawal is recorded, so the stored `shown_text` is a sentence a person actually read rather
 * than a label invented after the fact.
 */
export const UNSUBSCRIBE_CONFIRM_TEXT =
  'Stop the news and updates Eisora sends you. Receipts, security notices and other messages about your account still arrive.';

/** The button on that page. */
export const UNSUBSCRIBE_CONFIRM_ACTION = 'Stop these emails';

/** The heading and sentence after a link has ended the class for its address. */
export const UNSUBSCRIBE_DONE_TITLE = 'You have stopped these emails';
export const UNSUBSCRIBE_DONE_TEXT =
  'Eisora will not send you news and updates again. Receipts, security notices and other messages about your account still arrive.';

/** The path a removal link points at on the MCP Worker; one path serves every class. */
export const UNSUBSCRIBE_PATH = '/email/unsubscribe/';

/** The prefix on a removal token, so a stray string in a path is recognisable in a log or a ticket. */
export const UNSUBSCRIBE_TOKEN_PREFIX = 'zmcpu_';

/** The canonical address a decision belongs to: surrounding space removed, lower-cased. */
export function canonicalMailAddress(address: string): string {
  return address.trim().toLowerCase();
}

/** One removal token: `zmcpu_` plus 256 random bits in unpadded base64url (43 characters). */
export function newUnsubscribeToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `${UNSUBSCRIBE_TOKEN_PREFIX}${encoded}`;
}

/** SHA-256 of a removal token, lowercase hex. The token is never stored; this is. */
export async function unsubscribeTokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export const EMAIL_CONSENT_SQL = {
  /** The decision write: one row per address and class, the latest decision and its wording. */
  record: `
    INSERT INTO email_consent (address, mail_class, decision, decided_at, shown_text)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (address, mail_class) DO UPDATE SET
      decision = excluded.decision,
      decided_at = excluded.decided_at,
      shown_text = excluded.shown_text
    RETURNING address, mail_class, decision, decided_at, shown_text
  `,
  find: `
    SELECT address, mail_class, decision, decided_at, shown_text
    FROM email_consent
    WHERE address = ? AND mail_class = ?
  `,
  /**
   * Withdraw only a decision that is still `granted`: a repeat click or a racing second link changes
   * nothing, so the first withdrawal's instant and wording stay the record.
   */
  withdraw: `
    UPDATE email_consent
    SET decision = 'withdrawn', decided_at = ?, shown_text = ?
    WHERE address = ? AND mail_class = ? AND decision = 'granted'
    RETURNING address, mail_class, decision, decided_at, shown_text
  `,
  recordToken: `
    INSERT INTO email_unsubscribe_tokens (token_hash, address, mail_class, created_at)
    VALUES (?, ?, ?, ?)
  `,
  findToken: `
    SELECT address, mail_class, created_at
    FROM email_unsubscribe_tokens
    WHERE token_hash = ?
  `,
} as const;

export interface EmailConsent {
  address: string;
  mailClass: ConsentClass;
  decision: ConsentDecision;
  /** Epoch milliseconds the decision was taken. */
  decidedAt: number;
  /** The exact wording shown when the decision was taken. */
  shownText: string;
}

export interface RecordConsentInput {
  address: string;
  mailClass: ConsentClass;
  decision: ConsentDecision;
  /** Epoch milliseconds, from the caller. */
  at: number;
  /** The exact text shown when the decision was taken; empty is refused. */
  shownText: string;
}

/** A withdrawal carries no decision field: it always records `withdrawn`. */
export type WithdrawConsentInput = Omit<RecordConsentInput, 'decision'>;

export interface UnsubscribeToken {
  address: string;
  mailClass: ConsentClass;
  /** Epoch milliseconds the token was minted. */
  createdAt: number;
}

interface EmailConsentRow {
  address: string;
  mail_class: ConsentClass;
  decision: ConsentDecision;
  decided_at: number;
  shown_text: string;
}

interface TokenRow {
  address: string;
  mail_class: ConsentClass;
  created_at: number;
}

function asConsent(record: EmailConsentRow): EmailConsent {
  return {
    address: record.address,
    mailClass: record.mail_class,
    decision: record.decision,
    decidedAt: record.decided_at,
    shownText: record.shown_text,
  };
}

function checkedClass(mailClass: MailClass): ConsentClass {
  if (!CONSENT_CLASSES.includes(mailClass as ConsentClass)) {
    throw new Error(`not a non-transactional email class: ${mailClass}`);
  }
  return mailClass as ConsentClass;
}

function checkedShownText(shownText: string): string {
  if (typeof shownText !== 'string' || shownText.trim() === '') {
    throw new Error('a consent decision must record the text shown at the time');
  }
  return shownText;
}

export class EmailConsentRepository {
  constructor(private readonly db: D1Database) {}

  /** Record the decision for one address and class, replacing the previous decision and its wording. */
  async record(input: RecordConsentInput): Promise<EmailConsent> {
    const address = canonicalMailAddress(input.address);
    const mailClass = checkedClass(input.mailClass);
    const shownText = checkedShownText(input.shownText);
    const row = await this.db
      .prepare(EMAIL_CONSENT_SQL.record)
      .bind(address, mailClass, input.decision, input.at, shownText)
      .first<EmailConsentRow>();
    if (row === null) throw new Error('email_consent record wrote no row');
    return asConsent(row);
  }

  /** The current decision for one address and class, or null when none was ever recorded. */
  async find(address: string, mailClass: MailClass): Promise<EmailConsent | null> {
    const checked = checkedClass(mailClass);
    const row = await this.db
      .prepare(EMAIL_CONSENT_SQL.find)
      .bind(canonicalMailAddress(address), checked)
      .first<EmailConsentRow>();
    return row === null ? null : asConsent(row);
  }

  /**
   * Withdraw a granted decision. A repeat or a race changes nothing and answers false, so the first
   * withdrawal's instant and wording remain the record.
   */
  async withdraw(input: WithdrawConsentInput): Promise<boolean> {
    const address = canonicalMailAddress(input.address);
    const mailClass = checkedClass(input.mailClass);
    const shownText = checkedShownText(input.shownText);
    const row = await this.db
      .prepare(EMAIL_CONSENT_SQL.withdraw)
      .bind(input.at, shownText, address, mailClass)
      .first<EmailConsentRow>();
    return row !== null;
  }

  /** Store the hash of one removal token minted for an address and class. Never the token. */
  async recordToken(input: { tokenHash: string; address: string; mailClass: MailClass; at: number }): Promise<void> {
    if (typeof input.tokenHash !== 'string' || input.tokenHash.trim() === '') {
      throw new Error('an unsubscribe token must be recorded as its hash');
    }
    await this.db
      .prepare(EMAIL_CONSENT_SQL.recordToken)
      .bind(input.tokenHash, canonicalMailAddress(input.address), checkedClass(input.mailClass), input.at)
      .run();
  }

  /** The address and class a removal token hash names, or null when the hash is unknown. */
  async findToken(tokenHash: string): Promise<UnsubscribeToken | null> {
    const row = await this.db.prepare(EMAIL_CONSENT_SQL.findToken).bind(tokenHash).first<TokenRow>();
    if (row === null) return null;
    return { address: row.address, mailClass: row.mail_class, createdAt: row.created_at };
  }
}
