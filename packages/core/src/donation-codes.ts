/**
 * Redeemable donation codes (issue #154): a payment that arrives through a channel with no field to name
 * the buyer's account (Ko-fi, a bank transfer, a gift) becomes a code the buyer spends from the dashboard
 * while signed in.
 *
 * The code is 128 bits from `crypto.getRandomValues`, written in Crockford's base32 as 26 characters and
 * shown in groups of four (`XXXX-XXXX-...-XX`). Only its SHA-256 is stored. Input is canonicalised first
 * (case, hyphens, spaces and the I/L/O ambiguities forgiven), and the hash is of the canonical form, so
 * every way of typing one code reaches the same row. A code that is not 26 canonical characters, or that
 * would decode to 2^128 or more, is not a code and `null`, never an exception: the caller answers HTTP.
 *
 * Spending is one batch (see `DonationCodeRepository.redeem`). Pure like the rest of this package: the
 * clock is the caller's argument and nothing here logs, so the plaintext has nowhere to leak but the
 * return value of `generateDonationCode`.
 */

import { AuditRepository } from './audit';
import { donationAmountAccepted } from './donations';
import { TenantsRepository } from './tenants';

/** Crockford's base32: no I, L, O or U, so a code read aloud or off a receipt cannot be misheard into another. */
export const DONATION_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** 128 bits at five bits a character is 26 characters (the first carries only three bits). */
export const DONATION_CODE_LENGTH = 26;
export const DONATION_CODE_BITS = 128;
/** The longest raw input looked at; anything longer is refused before it is scanned. */
const MAX_INPUT_LENGTH = 64;

const CODE_LIMIT = 1n << BigInt(DONATION_CODE_BITS);

/** The 26-character canonical text of 16 bytes, big-endian. */
export function encodeDonationCode(bytes: Uint8Array): string {
  if (bytes.length !== DONATION_CODE_BITS / 8) throw new RangeError('a donation code is 16 bytes');
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let text = '';
  for (let index = 0; index < DONATION_CODE_LENGTH; index += 1) {
    text = DONATION_CODE_ALPHABET.charAt(Number(value & 31n)) + text;
    value >>= 5n;
  }
  return text;
}

/**
 * The 16 bytes a canonical code spells, or null when it is not one: wrong length, a character outside the
 * alphabet, or a value of 2^128 or more (the 26th character's two spare bits set).
 */
export function decodeDonationCode(canonical: string): Uint8Array | null {
  if (canonical.length !== DONATION_CODE_LENGTH) return null;
  let value = 0n;
  for (const character of canonical) {
    const digit = DONATION_CODE_ALPHABET.indexOf(character);
    if (digit === -1) return null;
    value = (value << 5n) | BigInt(digit);
  }
  if (value >= CODE_LIMIT) return null;
  const bytes = new Uint8Array(DONATION_CODE_BITS / 8);
  for (let index = bytes.length - 1; index >= 0; index -= 1) {
    bytes[index] = Number(value & 255n);
    value >>= 8n;
  }
  return bytes;
}

/**
 * The one canonical form of what a person typed, or null when it is not a donation code.
 *
 * Trim, uppercase, drop hyphens and spaces, read I and L as 1 and O as 0 (Crockford's own rule), and
 * accept nothing else outside the alphabet: `U` is not forgiven, because it is not a misreading of any
 * character the alphabet has. The result decodes, so a value over the 128-bit range is refused here too.
 */
export function canonicalDonationCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > MAX_INPUT_LENGTH) return null;
  const canonical = input.trim().toUpperCase().replace(/[-\s]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  return decodeDonationCode(canonical) === null ? null : canonical;
}

/** The form a person is shown and types: the canonical code in groups of four, hyphen-separated. */
export function formatDonationCode(canonical: string): string {
  return canonical.match(/.{1,4}/g)?.join('-') ?? canonical;
}

/** SHA-256 of a canonical code, lowercase hex: the only form of the code that is stored. */
export async function donationCodeHash(canonical: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The hash of whatever a person typed, or null when it is not a code. Every presentation of one code hashes alike. */
export async function hashDonationCodeInput(input: unknown): Promise<string | null> {
  const canonical = canonicalDonationCode(input);
  return canonical === null ? null : donationCodeHash(canonical);
}

export interface GeneratedDonationCode {
  /** The code as shown: grouped by four. This is the only moment it exists in plaintext. */
  code: string;
  /** What is stored. */
  hash: string;
}

/** A fresh code and its hash. The plaintext is returned once and kept nowhere. */
export async function generateDonationCode(): Promise<GeneratedDonationCode> {
  const canonical = encodeDonationCode(crypto.getRandomValues(new Uint8Array(DONATION_CODE_BITS / 8)));
  return { code: formatDonationCode(canonical), hash: await donationCodeHash(canonical) };
}

/** The domain separator the Ko-fi code HMAC signs, versioned so a later rule can be added without collisions. */
export const KOFI_CODE_MESSAGE_PREFIX = 'kofi-code:v1:';

/**
 * The code minted for one Ko-fi payment, derived statelessly from the transaction id and the Worker's
 * `KOFI_CODE_KEY`. It is `first 16 bytes of HMAC-SHA-256(key, 'kofi-code:v1:' + kofiTransactionId)`,
 * encoded in the same 26-character Crockford shape and formatted the same way as a random code, so the
 * parser and the redeem page accept it unchanged. The same transaction always yields the same code and
 * different ones different codes; nothing is stored but the hash this returns alongside.
 *
 * The key is a caller argument like every other input to this package; the Worker passes its secret and
 * refuses closed before calling this when the key is absent. The plaintext has nowhere to leak but the
 * return value.
 */
export async function deriveKofiDonationCode(key: string, kofiTransactionId: string): Promise<GeneratedDonationCode> {
  if (key === '') throw new RangeError('a Ko-fi code needs a key');
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(KOFI_CODE_MESSAGE_PREFIX + kofiTransactionId)),
  );
  const canonical = encodeDonationCode(mac.slice(0, DONATION_CODE_BITS / 8));
  return { code: formatDonationCode(canonical), hash: await donationCodeHash(canonical) };
}

/** Every SQL string this module issues. Exported for the injection test. */
export const DONATION_CODE_SQL = {
  insert: 'INSERT INTO donation_codes (code_hash, amount, created_at) VALUES (?, ?, ?)',
  /**
   * Mint the one code for a Ko-fi payment: `?1` the hash, `?2` the instant, `?3` the transaction id. The
   * amount and the link are selected from the payment's own row, never bound from a request, and only
   * while that row is still `pending` and unclaimed. `ON CONFLICT DO NOTHING` on the unique hash and the
   * unique `kofi_transaction_id` partial index makes a repeated fetch free: a racing second fetch cannot
   * create a second row, and a payment claimed in between creates none at all.
   */
  insertForKofi: `INSERT INTO donation_codes (code_hash, amount, created_at, kofi_transaction_id)
SELECT ?1, k.amount, ?2, k.kofi_transaction_id
FROM kofi_donations k
WHERE k.kofi_transaction_id = ?3 AND k.outcome = 'pending' AND k.claimed_at IS NULL
ON CONFLICT DO NOTHING`,
  byKofiTransaction:
    'SELECT code_hash, amount, redeemed_at, redeemed_tenant_id FROM donation_codes WHERE kofi_transaction_id = ?',
  /**
   * `?1` the instant, `?2` the tenant, `?3` the hash. The `redeemed_at IS NULL` predicate is what makes a
   * code spendable once: a spent or unknown hash matches no row, and `RETURNING` then answers nothing.
   * A code linked to a Ko-fi payment is also spendable only while that payment is still `pending` and
   * unclaimed, so a payment claimed by email first refuses the code and writes nothing; an operator code
   * (no link) is unaffected. The amount comes back from the row, so what a code is worth is never what a
   * request says.
   */
  spend: `
    UPDATE donation_codes
    SET redeemed_at = ?1, redeemed_tenant_id = ?2
    WHERE code_hash = ?3 AND redeemed_at IS NULL
      AND (
        kofi_transaction_id IS NULL
        OR EXISTS (
          SELECT 1 FROM kofi_donations k
          WHERE k.kofi_transaction_id = donation_codes.kofi_transaction_id
            AND k.outcome = 'pending' AND k.claimed_at IS NULL
        )
      )
    RETURNING amount
  `,
  /**
   * The Ko-fi payment's half of spending a linked code: `?1` the instant, `?2` the tenant, `?3` the hash.
   * It runs AFTER the spend in `DonationCodeRepository.redeem`'s batch, so `redeemed_at = ?1` and
   * `redeemed_tenant_id = ?2` prove this batch's spend just happened; a code that did not spend matches
   * nothing, and an operator code (`kofi_transaction_id IS NULL`) never matches. The payment's own
   * `pending` + `claimed_at IS NULL` predicate is the second mutex, so an email claim first leaves nothing
   * for this to claim.
   */
  claimKofi: `
    UPDATE kofi_donations
    SET claimed_at = ?1, claimed_tenant_id = ?2
    WHERE kofi_transaction_id = (
      SELECT kofi_transaction_id FROM donation_codes
      WHERE code_hash = ?3 AND kofi_transaction_id IS NOT NULL
        AND redeemed_at = ?1 AND redeemed_tenant_id = ?2
    )
      AND outcome = 'pending' AND claimed_at IS NULL
  `,
  byHash: 'SELECT amount, redeemed_at, redeemed_tenant_id FROM donation_codes WHERE code_hash = ?',
} as const;

/** What a spent code added. */
export interface DonationCodeRedeemed {
  /** The code's own money string, from its row. */
  amount: string;
  /** Epoch milliseconds the boost now ends. */
  boostUntil: number;
}

/** A code as stored, read by its hash. Carries no plaintext, because none is stored. */
export interface DonationCodeRow {
  amount: string;
  redeemedAt: number | null;
  redeemedTenantId: string | null;
}

export class DonationCodeRepository {
  constructor(private readonly db: D1Database) {}

  /**
   * Store one code: one INSERT of `(code_hash, amount, created_at)`. `amount` must pass
   * `donationAmountAccepted` (a plain decimal inside the donation range) or this throws, so nothing
   * unpayable is ever stored as worth something. A hash that is already stored fails the UNIQUE
   * constraint loudly; nothing secret is returned.
   */
  async issue(codeHash: string, amount: string, createdAt: number): Promise<void> {
    const accepted = donationAmountAccepted(amount);
    if (accepted === null) throw new RangeError('donation code amount is not an acceptable donation amount');
    await this.db.prepare(DONATION_CODE_SQL.insert).bind(codeHash, accepted, createdAt).run();
  }

  /**
   * Mint and link the one code for a Ko-fi payment: amount and link come from the payment's own row, so
   * the request never names either. Returns true only when this call inserted the row; false means the
   * payment was already linked (a repeat fetch), or ceased to be claimable before the insert. The caller
   * decides between returning the same deterministic code and refusing `not_claimable`; this method only
   * reports which insert happened.
   */
  async issueKofi(codeHash: string, kofiTransactionId: string, createdAt: number): Promise<boolean> {
    const result = await this.db
      .prepare(DONATION_CODE_SQL.insertForKofi)
      .bind(codeHash, createdAt, kofiTransactionId)
      .run();
    return result.meta.changes > 0;
  }

  async byKofiTransaction(kofiTransactionId: string): Promise<(DonationCodeRow & { hash: string }) | null> {
    const row = await this.db.prepare(DONATION_CODE_SQL.byKofiTransaction).bind(kofiTransactionId).first<{
      code_hash: string;
      amount: string;
      redeemed_at: number | null;
      redeemed_tenant_id: string | null;
    }>();
    return row === null
      ? null
      : {
          hash: row.code_hash,
          amount: row.amount,
          redeemedAt: row.redeemed_at,
          redeemedTenantId: row.redeemed_tenant_id,
        };
  }

  async byHash(codeHash: string): Promise<DonationCodeRow | null> {
    const row = await this.db.prepare(DONATION_CODE_SQL.byHash).bind(codeHash).first<{
      amount: string;
      redeemed_at: number | null;
      redeemed_tenant_id: string | null;
    }>();
    return row === null
      ? null
      : { amount: row.amount, redeemedAt: row.redeemed_at, redeemedTenantId: row.redeemed_tenant_id };
  }

  /**
   * Spend one code for one tenant, atomically: the boost, the audit row, the spend and — for a code
   * linked to a Ko-fi payment — that payment's claim are one `db.batch()`, and either all happen or none
   * does. Null means the code was unknown or already spent (or its linked payment was already claimed),
   * and nothing was written.
   *
   * THE TRAP, AND THE ORDER THAT AVOIDS IT. A D1 batch is one transaction but does not stop when a
   * statement matches no row, so a spend that matched nothing would still be followed by a boost and an
   * audit row. The boost and the audit row therefore come FIRST, each carrying the condition "this code
   * exists and is still unspent, and if it is linked to a Ko-fi payment that payment is still pending and
   * unclaimed", and the spend comes after them and flips it. The batch is a single transaction and D1 runs
   * batches one at a time, so the guards see the state before any write: a spendable code gets all three
   * grants, and a spent, unknown or already-claimed variant gets none. This is not the other obvious shape
   * (spend first, then guard on `redeemed_at = now AND redeemed_tenant_id = tenant`), because that guard
   * is also true for a second request of the same tenant landing in the same millisecond, which would
   * extend the boost twice for one code. Nothing here depends on the clock being unique.
   *
   * The Ko-fi claim statement runs LAST, after the spend, and keys on the spend's own `redeemed_at = now`
   * and `redeemed_tenant_id = tenant` plus the payment's `pending` + `claimed_at IS NULL` mutex. An
   * operator code has no link and matches nothing, so it behaves exactly as before; a linked code whose
   * payment was claimed by email first fails every guard and writes nothing.
   *
   * `now` is read once by the caller and is the instant of the spend, the boost, the audit row and the
   * claim. The boost is `TenantsRepository`'s own arithmetic (one constant, one formula), the audit row is
   * `AuditRepository`'s, with the code's amount read from the code's row.
   */
  async redeem(
    codeHash: string,
    tenantId: string,
    accountId: number,
    now: number,
  ): Promise<DonationCodeRedeemed | null> {
    const boost = new TenantsRepository(this.db).boostForCodeStatement(tenantId, new Date(now), codeHash);
    const audit = new AuditRepository(this.db).recordDonationCodeStatement({
      tenantId,
      actorId: String(accountId),
      codeHash,
      at: now,
    });
    const spend = this.db.prepare(DONATION_CODE_SQL.spend).bind(now, tenantId, codeHash);
    const claim = this.db.prepare(DONATION_CODE_SQL.claimKofi).bind(now, tenantId, codeHash);

    const [boosted, , spent] = await this.db.batch<{ boost_until?: number; amount?: string }>([
      boost,
      audit,
      spend,
      claim,
    ]);
    const amount = spent?.results[0]?.amount;
    const boostUntil = boosted?.results[0]?.boost_until;
    if (amount === undefined || boostUntil === undefined) return null;
    return { amount, boostUntil };
  }
}
