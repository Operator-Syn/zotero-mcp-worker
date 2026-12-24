import { env } from 'cloudflare:test';
import {
  AuditRepository,
  BOOST_DURATION_DAYS,
  canonicalDonationCode,
  DONATION_CODE_ALPHABET,
  DONATION_CODE_LENGTH,
  DONATION_CODE_SQL,
  DonationCodeRepository,
  decodeDonationCode,
  deriveKofiDonationCode,
  donationCodeHash,
  encodeDonationCode,
  formatDonationCode,
  generateDonationCode,
  hashDonationCodeInput,
  KOFI_CODE_MESSAGE_PREFIX,
  KofiDonationRepository,
  TenantsRepository,
} from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../migrations/0001_tenants.sql?raw';
import migration0003 from '../migrations/0003_tenant_boost.sql?raw';
import migration0007 from '../migrations/0007_audit_events.sql?raw';
import migration0008 from '../migrations/0008_donations.sql?raw';
import migration0012 from '../migrations/0012_audit_credential_rotated.sql?raw';
import migration0017 from '../migrations/0017_audit_suspension.sql?raw';
import migration0022 from '../migrations/0022_donation_codes.sql?raw';
import migration0023 from '../migrations/0023_kofi_donations.sql?raw';
import migration0024 from '../migrations/0024_kofi_donation_claims.sql?raw';
import migration0025 from '../migrations/0025_donation_codes_kofi.sql?raw';
import migration0026 from '../migrations/0026_kofi_claim_email_state.sql?raw';

/**
 * Issue #154: the donation code. The format and canonicalisation are pure; the repository is tested
 * against the real migration, because the single-use guarantee lives in the SQL and not in this module.
 * D1 survives across tests here, so every test starts from no schema.
 */

const db = env.DB;
const NOW = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const AMOUNT = '25.00';

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function resetSchema(): Promise<void> {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS donation_codes'),
    db.prepare('DROP TABLE IF EXISTS kofi_donations'),
    db.prepare('DROP TABLE IF EXISTS donation_events'),
    db.prepare('DROP TABLE IF EXISTS audit_events'),
    db.prepare('DROP TABLE IF EXISTS usage_rate'),
    db.prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  const schema = [
    ...statements(migration0001),
    ...statements(migration0003),
    ...statements(migration0007),
    ...statements(migration0008),
    ...statements(migration0012),
    ...statements(migration0017),
    ...statements(migration0022),
    ...statements(migration0023),
    ...statements(migration0024),
    ...statements(migration0025),
    ...statements(migration0026),
  ];
  await db.batch(schema.map((sql) => db.prepare(sql)));
}

async function seedTenant(tenantId: string): Promise<number> {
  const repo = new TenantsRepository(db);
  const account = await repo.createAccount({ authIssuer: 'https://auth.example', authSubject: `subject-${tenantId}` });
  await repo.createTenant({ id: tenantId, accountId: account.id });
  return account.id;
}

const KOFI_KEY = 'kofi-code-test-key-0123456789abcdef';
const KOFI_TX = 'bx-40f0-4e3c-9a15-7d2c1b9e6f20';
const KOFI_ADDRESS = 'donor@example.com';

async function seedKofi(
  kofiTransactionId = KOFI_TX,
  outcome: 'pending' | 'no_email' = 'pending',
  amount = AMOUNT,
): Promise<void> {
  await new KofiDonationRepository(db).recordIfNew({
    kofiTransactionId,
    messageId: `msg-${kofiTransactionId}`,
    type: 'Donation',
    amount,
    currency: 'USD',
    email: KOFI_ADDRESS,
    fromName: 'Jo Donor',
    receivedAt: NOW,
    outcome,
  });
}

describe('the code format', () => {
  it('round-trips 128 bits through 26 Crockford characters', () => {
    const bytes = Uint8Array.from({ length: 16 }, (_, index) => index * 17 + 3);
    const canonical = encodeDonationCode(bytes);
    expect(canonical).toHaveLength(DONATION_CODE_LENGTH);
    expect([...canonical].every((character) => DONATION_CODE_ALPHABET.includes(character))).toBe(true);
    expect(decodeDonationCode(canonical)).toEqual(bytes);
  });

  it('encodes the extremes: all zero and all ones', () => {
    expect(encodeDonationCode(new Uint8Array(16))).toBe('0'.repeat(26));
    const ones = encodeDonationCode(new Uint8Array(16).fill(255));
    expect(ones).toBe(`7${'Z'.repeat(25)}`);
    expect(decodeDonationCode(ones)).toEqual(new Uint8Array(16).fill(255));
  });

  it('refuses to decode a value of 2^128 or more', () => {
    expect(decodeDonationCode(`8${'0'.repeat(25)}`)).toBeNull();
    expect(decodeDonationCode('Z'.repeat(26))).toBeNull();
    expect(canonicalDonationCode('Z'.repeat(26))).toBeNull();
  });

  it('shows a code in hyphenated groups of four and canonicalises it back', async () => {
    const { code } = await generateDonationCode();
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{2}$/);
    expect(canonicalDonationCode(code)).toBe(code.replaceAll('-', ''));
    expect(formatDonationCode(code.replaceAll('-', ''))).toBe(code);
  });

  it('draws different codes from the random source', async () => {
    const codes = await Promise.all(Array.from({ length: 20 }, () => generateDonationCode()));
    expect(new Set(codes.map((entry) => entry.code)).size).toBe(20);
  });
});

describe('canonicalisation', () => {
  const canonical = '0123456789ABCDEFGHJKMNPQRS';

  it('forgives case, hyphens, spaces and surrounding whitespace', () => {
    expect(canonicalDonationCode(canonical)).toBe(canonical);
    expect(canonicalDonationCode(canonical.toLowerCase())).toBe(canonical);
    expect(canonicalDonationCode(` ${formatDonationCode(canonical)}\n`)).toBe(canonical);
    expect(canonicalDonationCode(`${canonical.slice(0, 5)} ${canonical.slice(5, 11)}-${canonical.slice(11)}`)).toBe(
      canonical,
    );
  });

  it('reads I and L as 1 and O as 0', () => {
    expect(canonicalDonationCode(`I${'1'.repeat(25)}`)).toBe('1'.repeat(26));
    expect(canonicalDonationCode(`l${'L'.repeat(25)}`)).toBe('1'.repeat(26));
    expect(canonicalDonationCode(`o${'O'.repeat(25)}`)).toBe('0'.repeat(26));
  });

  it('refuses U and every other character outside the alphabet', () => {
    for (const bad of ['U', 'u', '!', '_', '@', 'é', '/', '+']) {
      expect(canonicalDonationCode(`${bad}${'0'.repeat(25)}`)).toBeNull();
    }
  });

  it('refuses the wrong length', () => {
    expect(canonicalDonationCode('')).toBeNull();
    expect(canonicalDonationCode('0'.repeat(25))).toBeNull();
    expect(canonicalDonationCode('0'.repeat(27))).toBeNull();
    expect(canonicalDonationCode('0'.repeat(500))).toBeNull();
  });

  it('refuses a value that is not text', () => {
    for (const bad of [undefined, null, 12, {}, [], ['0'.repeat(26)]]) expect(canonicalDonationCode(bad)).toBeNull();
  });
});

describe('the hash', () => {
  it('is the SHA-256 of the canonical text, lowercase hex, and the same for every presentation', async () => {
    const { code, hash } = await generateDonationCode();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const canonical = code.replaceAll('-', '');
    expect(await donationCodeHash(canonical)).toBe(hash);
    expect(await hashDonationCodeInput(code)).toBe(hash);
    expect(await hashDonationCodeInput(code.toLowerCase())).toBe(hash);
    expect(await hashDonationCodeInput(` ${canonical.slice(0, 8)} ${canonical.slice(8)} `)).toBe(hash);
  });

  it('differs for different codes and is null for something that is not a code', async () => {
    const a = await generateDonationCode();
    const b = await generateDonationCode();
    expect(a.hash).not.toBe(b.hash);
    expect(await hashDonationCodeInput('not a code')).toBeNull();
  });
});

describe('deriveKofiDonationCode', () => {
  it('is the first 16 bytes of HMAC-SHA-256 of the versioned transaction id, in the existing code format', async () => {
    const transaction = 'tx-2f1e-4b8a-9c7d-0e6f1a2b3c4d';
    const derived = await deriveKofiDonationCode(KOFI_KEY, transaction);
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(KOFI_KEY),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, encoder.encode(`${KOFI_CODE_MESSAGE_PREFIX}${transaction}`)),
    );
    const canonical = encodeDonationCode(mac.slice(0, 16));
    expect(derived.code).toBe(formatDonationCode(canonical));
    expect(derived.hash).toBe(await donationCodeHash(canonical));
    expect(canonicalDonationCode(derived.code)).toBe(canonical);
    expect(derived.code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{2}$/);
  });

  it('is deterministic per transaction and differs for another transaction or another key', async () => {
    const first = await deriveKofiDonationCode(KOFI_KEY, KOFI_TX);
    expect(await deriveKofiDonationCode(KOFI_KEY, KOFI_TX)).toEqual(first);
    expect((await deriveKofiDonationCode(KOFI_KEY, `${KOFI_TX}-other`)).code).not.toBe(first.code);
    expect((await deriveKofiDonationCode(`${KOFI_KEY}-other`, KOFI_TX)).code).not.toBe(first.code);
  });

  it('requires a non-empty key', async () => {
    await expect(deriveKofiDonationCode('', KOFI_TX)).rejects.toThrow(RangeError);
  });
});

describe('DonationCodeRepository', () => {
  beforeEach(async () => {
    await resetSchema();
  });

  it('stores only the hash: the plaintext is in no column', async () => {
    const { code, hash } = await generateDonationCode();
    await new DonationCodeRepository(db).issue(hash, AMOUNT, NOW);
    const row = await db.prepare('SELECT * FROM donation_codes').first<Record<string, unknown>>();
    expect(row).toMatchObject({ code_hash: hash, amount: AMOUNT, created_at: NOW, redeemed_at: null });
    const canonical = code.replaceAll('-', '');
    for (const value of Object.values(row ?? {})) {
      expect(String(value)).not.toContain(canonical);
      expect(String(value)).not.toContain(code);
    }
  });

  it('refuses an amount that is not an acceptable donation, and a hash stored twice', async () => {
    const repo = new DonationCodeRepository(db);
    const { hash } = await generateDonationCode();
    for (const bad of ['0.00', '1.24', '500.01', '-5', '10.001', '', 'free']) {
      await expect(repo.issue(hash, bad, NOW)).rejects.toThrow(RangeError);
    }
    await expect(repo.issue(hash, '1.25', NOW)).resolves.toBeUndefined();
    await expect(repo.issue(hash, AMOUNT, NOW)).rejects.toThrow();
  });

  it('spends a code once: the amount and the boost come back, a second spend matches nothing', async () => {
    const accountId = await seedTenant('tenant-a');
    const repo = new DonationCodeRepository(db);
    const { hash } = await generateDonationCode();
    await repo.issue(hash, AMOUNT, NOW);

    const first = await repo.redeem(hash, 'tenant-a', accountId, NOW + 5);
    expect(first).toEqual({ amount: AMOUNT, boostUntil: NOW + 5 + BOOST_DURATION_DAYS * DAY_MS });
    expect(await repo.byHash(hash)).toEqual({ amount: AMOUNT, redeemedAt: NOW + 5, redeemedTenantId: 'tenant-a' });

    expect(await repo.redeem(hash, 'tenant-a', accountId, NOW + 10)).toBeNull();
    const tenant = await new TenantsRepository(db).getTenant('tenant-a');
    expect(tenant?.boostUntil).toBe(NOW + 5 + BOOST_DURATION_DAYS * DAY_MS);
    expect(await new AuditRepository(db).listForTenant('tenant-a')).toEqual([
      {
        tenantId: 'tenant-a',
        actorKind: 'account',
        actorId: String(accountId),
        action: 'donation_received',
        field: 'donation',
        eventId: null,
        amount: AMOUNT,
        at: NOW + 5,
      },
    ]);
  });

  it('writes no boost and no audit row for an unknown hash', async () => {
    const accountId = await seedTenant('tenant-a');
    const repo = new DonationCodeRepository(db);
    const { hash } = await generateDonationCode();
    expect(await repo.redeem(hash, 'tenant-a', accountId, NOW)).toBeNull();
    expect((await new TenantsRepository(db).getTenant('tenant-a'))?.boostUntil).toBeNull();
    expect(await new AuditRepository(db).listForTenant('tenant-a')).toEqual([]);
  });

  it('does not extend twice when a second spend lands in the same millisecond for the same tenant', async () => {
    const accountId = await seedTenant('tenant-a');
    const repo = new DonationCodeRepository(db);
    const { hash } = await generateDonationCode();
    await repo.issue(hash, AMOUNT, NOW);

    const results = await Promise.all([
      repo.redeem(hash, 'tenant-a', accountId, NOW),
      repo.redeem(hash, 'tenant-a', accountId, NOW),
    ]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    expect((await new TenantsRepository(db).getTenant('tenant-a'))?.boostUntil).toBe(
      NOW + BOOST_DURATION_DAYS * DAY_MS,
    );
    expect(await new AuditRepository(db).listForTenant('tenant-a')).toHaveLength(1);
  });

  it('extends a live boost from its end, like a paid donation', async () => {
    const accountId = await seedTenant('tenant-a');
    const live = NOW + 3 * DAY_MS;
    await db.prepare('UPDATE tenants SET boost_until = ? WHERE id = ?').bind(live, 'tenant-a').run();
    const repo = new DonationCodeRepository(db);
    const { hash } = await generateDonationCode();
    await repo.issue(hash, AMOUNT, NOW);
    expect((await repo.redeem(hash, 'tenant-a', accountId, NOW))?.boostUntil).toBe(live + BOOST_DURATION_DAYS * DAY_MS);
  });

  it('stays spent, with no tenant, when the tenant that spent it is deleted', async () => {
    const accountId = await seedTenant('tenant-a');
    const repo = new DonationCodeRepository(db);
    const { hash } = await generateDonationCode();
    await repo.issue(hash, AMOUNT, NOW);
    await repo.redeem(hash, 'tenant-a', accountId, NOW);

    await db.prepare('DELETE FROM tenants WHERE id = ?').bind('tenant-a').run();
    expect(await repo.byHash(hash)).toEqual({ amount: AMOUNT, redeemedAt: NOW, redeemedTenantId: null });
    expect(await repo.redeem(hash, 'tenant-a', accountId, NOW + 1)).toBeNull();
  });

  it('refuses a tenant named by a code that is not spent', async () => {
    await seedTenant('tenant-a');
    const { hash } = await generateDonationCode();
    await new DonationCodeRepository(db).issue(hash, AMOUNT, NOW);
    await expect(
      db.prepare('UPDATE donation_codes SET redeemed_tenant_id = ? WHERE code_hash = ?').bind('tenant-a', hash).run(),
    ).rejects.toThrow();
  });

  it('keeps the plaintext out of every SQL string it issues', () => {
    for (const sql of Object.values(DONATION_CODE_SQL)) expect(sql).not.toMatch(/'[0-9A-Z]{26}'/);
  });

  it('mints one linked row for a Ko-fi payment: amount and link from the payment, only its hash stored', async () => {
    await seedKofi();
    const repo = new DonationCodeRepository(db);
    const derived = await deriveKofiDonationCode(KOFI_KEY, KOFI_TX);
    expect(await repo.issueKofi(derived.hash, KOFI_TX, NOW)).toBe(true);
    const row = await db.prepare('SELECT * FROM donation_codes').first<Record<string, unknown>>();
    expect(row).toMatchObject({
      code_hash: derived.hash,
      amount: AMOUNT,
      created_at: NOW,
      kofi_transaction_id: KOFI_TX,
      redeemed_at: null,
    });
    const canonical = derived.code.replaceAll('-', '');
    for (const value of Object.values(row ?? {})) {
      expect(String(value)).not.toContain(canonical);
      expect(String(value)).not.toContain(derived.code);
    }
    expect(await repo.byKofiTransaction(KOFI_TX)).toEqual({
      hash: derived.hash,
      amount: AMOUNT,
      redeemedAt: null,
      redeemedTenantId: null,
    });
  });

  it('mints no second row for the same payment, even a racing fetch', async () => {
    await seedKofi();
    const repo = new DonationCodeRepository(db);
    const derived = await deriveKofiDonationCode(KOFI_KEY, KOFI_TX);
    const results = await Promise.all([
      repo.issueKofi(derived.hash, KOFI_TX, NOW),
      repo.issueKofi(derived.hash, KOFI_TX, NOW),
      repo.issueKofi(derived.hash, KOFI_TX, NOW),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await db.prepare('SELECT * FROM donation_codes').all()).results).toHaveLength(1);
  });

  it('mints nothing for an unknown, non-pending or already-claimed payment', async () => {
    const accountId = await seedTenant('tenant-a');
    await seedKofi('tx-no-mail', 'no_email');
    await seedKofi();
    const repo = new DonationCodeRepository(db);
    const missing = await deriveKofiDonationCode(KOFI_KEY, 'tx-missing');
    const noMail = await deriveKofiDonationCode(KOFI_KEY, 'tx-no-mail');
    const pending = await deriveKofiDonationCode(KOFI_KEY, KOFI_TX);
    expect(await repo.issueKofi(missing.hash, 'tx-missing', NOW)).toBe(false);
    expect(await repo.issueKofi(noMail.hash, 'tx-no-mail', NOW)).toBe(false);
    await new KofiDonationRepository(db).claim(KOFI_TX, 'tenant-a', accountId, NOW);
    expect(await repo.issueKofi(pending.hash, KOFI_TX, NOW)).toBe(false);
    expect((await db.prepare('SELECT * FROM donation_codes').all()).results).toEqual([]);
  });

  it('redeems a linked code as one grant: boost, audit, code spent and Ko-fi row claimed', async () => {
    const accountId = await seedTenant('tenant-a');
    await seedKofi();
    const repo = new DonationCodeRepository(db);
    const derived = await deriveKofiDonationCode(KOFI_KEY, KOFI_TX);
    await repo.issueKofi(derived.hash, KOFI_TX, NOW);

    const redeemed = await repo.redeem(derived.hash, 'tenant-a', accountId, NOW + 5);
    expect(redeemed).toEqual({ amount: AMOUNT, boostUntil: NOW + 5 + BOOST_DURATION_DAYS * DAY_MS });
    expect(await repo.byHash(derived.hash)).toEqual({
      amount: AMOUNT,
      redeemedAt: NOW + 5,
      redeemedTenantId: 'tenant-a',
    });
    expect(await new KofiDonationRepository(db).byTransaction(KOFI_TX)).toMatchObject({
      claimedAt: NOW + 5,
      claimedTenantId: 'tenant-a',
    });
    expect(await new AuditRepository(db).listForTenant('tenant-a')).toEqual([
      {
        tenantId: 'tenant-a',
        actorKind: 'account',
        actorId: String(accountId),
        action: 'donation_received',
        field: 'donation',
        eventId: null,
        amount: AMOUNT,
        at: NOW + 5,
      },
    ]);

    expect(await repo.redeem(derived.hash, 'tenant-a', accountId, NOW + 10)).toBeNull();
    expect((await new TenantsRepository(db).getTenant('tenant-a'))?.boostUntil).toBe(
      NOW + 5 + BOOST_DURATION_DAYS * DAY_MS,
    );
    expect(await new AuditRepository(db).listForTenant('tenant-a')).toHaveLength(1);
    expect(await new KofiDonationRepository(db).byTransaction(KOFI_TX)).toMatchObject({
      claimedAt: NOW + 5,
      claimedTenantId: 'tenant-a',
    });
  });

  it('refuses a linked code when its payment was claimed by email first and writes nothing', async () => {
    const accountId = await seedTenant('tenant-a');
    await seedKofi();
    const repo = new DonationCodeRepository(db);
    const derived = await deriveKofiDonationCode(KOFI_KEY, KOFI_TX);
    await repo.issueKofi(derived.hash, KOFI_TX, NOW);
    const claimed = await new KofiDonationRepository(db).claim(KOFI_TX, 'tenant-a', accountId, NOW);
    expect(claimed).not.toBeNull();
    const boostAfterClaim = (await new TenantsRepository(db).getTenant('tenant-a'))?.boostUntil;

    expect(await repo.redeem(derived.hash, 'tenant-a', accountId, NOW + 10)).toBeNull();
    expect((await new TenantsRepository(db).getTenant('tenant-a'))?.boostUntil).toBe(boostAfterClaim);
    expect(await repo.byHash(derived.hash)).toEqual({ amount: AMOUNT, redeemedAt: null, redeemedTenantId: null });
    expect(await new AuditRepository(db).listForTenant('tenant-a')).toHaveLength(1);
    expect(await new KofiDonationRepository(db).byTransaction(KOFI_TX)).toMatchObject({
      claimedAt: NOW,
      claimedTenantId: 'tenant-a',
    });
  });

  it('makes a later email claim of a redeemed payment claim nothing', async () => {
    const accountId = await seedTenant('tenant-a');
    await seedKofi();
    const repo = new DonationCodeRepository(db);
    const derived = await deriveKofiDonationCode(KOFI_KEY, KOFI_TX);
    await repo.issueKofi(derived.hash, KOFI_TX, NOW);
    const redeemed = await repo.redeem(derived.hash, 'tenant-a', accountId, NOW + 5);
    expect(redeemed).not.toBeNull();

    expect(await new KofiDonationRepository(db).claim(KOFI_TX, 'tenant-a', accountId, NOW + 20)).toBeNull();
    expect((await new TenantsRepository(db).getTenant('tenant-a'))?.boostUntil).toBe(redeemed?.boostUntil);
    expect(await new AuditRepository(db).listForTenant('tenant-a')).toHaveLength(1);
    expect(await new KofiDonationRepository(db).byTransaction(KOFI_TX)).toMatchObject({
      claimedAt: NOW + 5,
      claimedTenantId: 'tenant-a',
    });
  });

  it('lets two racing redeems of a linked code produce one boost, one audit and one claim', async () => {
    const accountId = await seedTenant('tenant-a');
    await seedKofi();
    const repo = new DonationCodeRepository(db);
    const derived = await deriveKofiDonationCode(KOFI_KEY, KOFI_TX);
    await repo.issueKofi(derived.hash, KOFI_TX, NOW);

    const results = await Promise.all([
      repo.redeem(derived.hash, 'tenant-a', accountId, NOW + 5),
      repo.redeem(derived.hash, 'tenant-a', accountId, NOW + 5),
    ]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    expect((await new TenantsRepository(db).getTenant('tenant-a'))?.boostUntil).toBe(
      NOW + 5 + BOOST_DURATION_DAYS * DAY_MS,
    );
    expect(await new AuditRepository(db).listForTenant('tenant-a')).toHaveLength(1);
    expect(await new KofiDonationRepository(db).byTransaction(KOFI_TX)).toMatchObject({
      claimedAt: NOW + 5,
      claimedTenantId: 'tenant-a',
    });
  });

  it('lets a racing redeem and email claim grant exactly one of them', async () => {
    const accountId = await seedTenant('tenant-a');
    await seedKofi();
    const repo = new DonationCodeRepository(db);
    const derived = await deriveKofiDonationCode(KOFI_KEY, KOFI_TX);
    await repo.issueKofi(derived.hash, KOFI_TX, NOW);

    const [redeemed, claimed] = await Promise.all([
      repo.redeem(derived.hash, 'tenant-a', accountId, NOW + 5),
      new KofiDonationRepository(db).claim(KOFI_TX, 'tenant-a', accountId, NOW + 5),
    ]);
    expect([redeemed !== null, claimed !== null].filter(Boolean)).toHaveLength(1);
    expect((await new TenantsRepository(db).getTenant('tenant-a'))?.boostUntil).toBe(
      NOW + 5 + BOOST_DURATION_DAYS * DAY_MS,
    );
    expect(await new AuditRepository(db).listForTenant('tenant-a')).toHaveLength(1);
    expect((await repo.byHash(derived.hash))?.redeemedAt).toBe(redeemed !== null ? NOW + 5 : null);
    expect(await new KofiDonationRepository(db).byTransaction(KOFI_TX)).toMatchObject({
      claimedAt: NOW + 5,
      claimedTenantId: 'tenant-a',
    });
  });
});
