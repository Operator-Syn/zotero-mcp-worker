import { env as testEnv } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0027 from '../migrations/0027_email_consent.sql?raw';
import {
  CONSENT_CLASSES,
  canonicalMailAddress,
  EMAIL_CONSENT_SQL,
  EmailConsentRepository,
  newUnsubscribeToken,
  UNSUBSCRIBE_PATH,
  UNSUBSCRIBE_TOKEN_PREFIX,
  unsubscribeTokenHash,
} from '../src/email-consent';
import { farewell } from '../src/mail-templates/farewell';
import { keyAdded } from '../src/mail-templates/key-added';
import { keyRemoved } from '../src/mail-templates/key-removed';
import { tokenCreated } from '../src/mail-templates/token-created';
import { tokenRevoked } from '../src/mail-templates/token-revoked';

/**
 * Issue #136: the per-address consent decision and the removal-token hashes, against the real
 * migration. D1 survives across tests here, so every test starts from no tables. The migration is
 * read as text at build time, as the other schema tests do.
 */

const db = testEnv.DB;
const ADDRESS = 'Reader@Example.com';
const CANONICAL = 'reader@example.com';
const NOW = 1_700_000_000_000;
const CHECKBOX_TEXT = 'Send me news and updates from Eisora.';

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

const repo = new EmailConsentRepository(db);

beforeEach(async () => {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS email_unsubscribe_tokens'),
    db.prepare('DROP TABLE IF EXISTS email_consent'),
  ]);
  await db.batch(statements(migration0027).map((statement) => db.prepare(statement)));
});

describe('the consent record', () => {
  it('records the decision for one address and class with its instant and exact shown text', async () => {
    const saved = await repo.record({
      address: ADDRESS,
      mailClass: 'marketing',
      decision: 'granted',
      at: NOW,
      shownText: CHECKBOX_TEXT,
    });

    expect(saved).toEqual({
      address: CANONICAL,
      mailClass: 'marketing',
      decision: 'granted',
      decidedAt: NOW,
      shownText: CHECKBOX_TEXT,
    });
    expect(await repo.find(ADDRESS, 'marketing')).toEqual(saved);
    expect(canonicalMailAddress('  Person@Example.COM ')).toBe('person@example.com');
  });

  it('refuses a decision whose text shown is empty, and the schema refuses it too', async () => {
    await expect(
      repo.record({
        address: CANONICAL,
        mailClass: 'marketing',
        decision: 'granted',
        at: NOW,
        shownText: '   ',
      }),
    ).rejects.toThrow(/text shown/);

    await expect(
      db.prepare(EMAIL_CONSENT_SQL.record).bind(CANONICAL, 'marketing', 'granted', NOW, '').first(),
    ).rejects.toThrow();
  });

  it('replaces the previous decision and wording, keeping one row per address and class', async () => {
    await repo.record({
      address: CANONICAL,
      mailClass: 'marketing',
      decision: 'granted',
      at: NOW,
      shownText: CHECKBOX_TEXT,
    });
    const changed = await repo.record({
      address: CANONICAL,
      mailClass: 'marketing',
      decision: 'withdrawn',
      at: NOW + 500,
      shownText: 'A second sentence shown later.',
    });
    expect(changed.decision).toBe('withdrawn');
    expect(changed.decidedAt).toBe(NOW + 500);
    expect(changed.shownText).toBe('A second sentence shown later.');
    const rows = await db.prepare('SELECT COUNT(*) AS n FROM email_consent').first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });

  it('withdraws only a granted decision: a repeat keeps the first withdrawal and answers false', async () => {
    const withdrawnAt = NOW + 100;
    const withdrawnText = 'The removal page wording.';
    await repo.record({
      address: CANONICAL,
      mailClass: 'marketing',
      decision: 'granted',
      at: NOW,
      shownText: CHECKBOX_TEXT,
    });
    await expect(
      repo.withdraw({
        address: CANONICAL,
        mailClass: 'marketing',
        at: withdrawnAt,
        shownText: withdrawnText,
      }),
    ).resolves.toBe(true);

    await expect(
      repo.withdraw({
        address: CANONICAL,
        mailClass: 'marketing',
        at: withdrawnAt + 50,
        shownText: 'A later click shown text.',
      }),
    ).resolves.toBe(false);
    expect(await repo.find(CANONICAL, 'marketing')).toMatchObject({
      decision: 'withdrawn',
      decidedAt: withdrawnAt,
      shownText: withdrawnText,
    });
  });

  it('refuses a class that is not in the non-transactional vocabulary', async () => {
    expect(CONSENT_CLASSES).toEqual(['marketing']);
    await expect(
      repo.record({
        address: CANONICAL,
        mailClass: 'service' as 'marketing',
        decision: 'granted',
        at: NOW,
        shownText: CHECKBOX_TEXT,
      }),
    ).rejects.toThrow(/non-transactional/);
    expect(await repo.find(CANONICAL, 'marketing')).toBeNull();
  });

  it('uses prepared statements with placeholders only', () => {
    for (const sql of Object.values(EMAIL_CONSENT_SQL)) {
      expect(sql).toContain('?');
      expect(sql).not.toMatch(/\$\{/);
    }
  });
});

describe('the removal tokens', () => {
  it('mints zmcpu_ plus 256 random bits and stores only the hash', async () => {
    const token = newUnsubscribeToken();
    expect(UNSUBSCRIBE_TOKEN_PREFIX).toBe('zmcpu_');
    expect(token).toMatch(/^zmcpu_[A-Za-z0-9_-]{43}$/);
    expect(newUnsubscribeToken()).not.toBe(token);

    const hash = await unsubscribeTokenHash(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    await repo.record({
      address: ADDRESS,
      mailClass: 'marketing',
      decision: 'granted',
      at: NOW,
      shownText: CHECKBOX_TEXT,
    });
    await repo.recordToken({ tokenHash: hash, address: ADDRESS, mailClass: 'marketing', at: NOW + 10 });

    const stored = await db.prepare('SELECT * FROM email_unsubscribe_tokens').all<Record<string, unknown>>();
    expect(stored.results).toHaveLength(1);
    expect(JSON.stringify(stored.results)).not.toContain(token);
    expect(stored.results[0]).toMatchObject({
      token_hash: hash,
      address: CANONICAL,
      mail_class: 'marketing',
      created_at: NOW + 10,
    });
    expect(await repo.findToken(hash)).toEqual({
      address: CANONICAL,
      mailClass: 'marketing',
      createdAt: NOW + 10,
    });
    expect(await repo.findToken('0'.repeat(64))).toBeNull();
    expect(UNSUBSCRIBE_PATH).toBe('/email/unsubscribe/');
  });

  it('refuses an empty token hash and a non-transactional class outside the vocabulary', async () => {
    await expect(
      repo.recordToken({ tokenHash: '', address: CANONICAL, mailClass: 'marketing', at: NOW }),
    ).rejects.toThrow(/hash/);
    await expect(
      repo.recordToken({
        tokenHash: 'a'.repeat(64),
        address: CANONICAL,
        mailClass: 'service' as 'marketing',
        at: NOW,
      }),
    ).rejects.toThrow(/non-transactional/);
  });
});

describe('the message-class rules the document owns', () => {
  it('pins the security subjects as statements of fact from the subject alone', () => {
    const subjects = [
      keyAdded.render({ endpoint: 'https://mcp.example.test/mcp' }).subject,
      keyRemoved.render({}).subject,
      tokenCreated.render({ label: 'Laptop' }).subject,
      tokenRevoked.render({}).subject,
    ];
    expect(subjects).toEqual([
      'Your Zotero key is connected to Eisora',
      'Your Zotero key was removed from Eisora',
      'An Eisora access token was created',
      'An Eisora access token was revoked',
    ]);
    for (const subject of subjects) {
      expect(subject).toMatch(
        /^(Your Zotero key|An Eisora access token) (is connected|was removed|was created|was revoked)/,
      );
      expect(subject).not.toMatch(/[!]|news|offer|sale|update/i);
    }
  });

  it('keeps every registered template in the transactional service class today', () => {
    for (const template of [farewell, keyAdded, keyRemoved, tokenCreated, tokenRevoked]) {
      expect(template.class).toBe('service');
    }
  });
});
