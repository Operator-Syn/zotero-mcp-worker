import { env as testEnv } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0021 from '../migrations/0021_email_log.sql?raw';
import { ACCOUNT_DELETION_GRACE_DAYS } from '../src/account-deletion';
import { EmailLogRepository } from '../src/email-log';
import { isMailAddress, MAIL_FROM, MAILJET_SEND_URL, type MailEnv, type SendMailInput, sendMail } from '../src/mail';
import { allowanceSpent } from '../src/mail-templates/allowance-spent';
import { boostEnding } from '../src/mail-templates/boost-ending';
import { farewell } from '../src/mail-templates/farewell';
import { keyAdded } from '../src/mail-templates/key-added';
import { keyRemoved } from '../src/mail-templates/key-removed';
import {
  CARD_WIDTH_PX,
  desk,
  deskDeep,
  ink,
  inkSoft,
  manila,
  marker,
  paper,
  paperOld,
  redPen,
  serif,
} from '../src/mail-templates/palette';
import { POLICY_PAGES, policyUpdated } from '../src/mail-templates/policy-updated';
import { escapeHtml } from '../src/mail-templates/shared';
import { tokenCreated } from '../src/mail-templates/token-created';
import { tokenRevoked } from '../src/mail-templates/token-revoked';
import { RETENTION_DAYS } from '../src/retention';

/**
 * Issue #134: the mailer, with Mailjet stubbed. Every guarantee in
 * `docs/15-email.md` is its own test, and the row is read straight from the
 * D1 binding, not through the module under test.
 */

const db = testEnv.DB;
const API_KEY = 'mj-public-key-0123456789';
const SECRET_KEY = 'mj-private-secret-abcdef';
const SECRETS = { MAILJET_API_KEY: API_KEY, MAILJET_SECRET_KEY: SECRET_KEY };
const ENDPOINT = 'https://mcp.example.test/mcp';
const TENANT = 'tenant-0b7e6c1a';
const KEY = '3f2b8c1e-9a4d-4e7b-8c21-5d6e7f809a1b';

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

function input(overrides: Partial<SendMailInput<'key-added'>> = {}): SendMailInput<'key-added'> {
  return {
    tenantId: TENANT,
    to: 'person@example.com',
    template: 'key-added',
    vars: { endpoint: ENDPOINT },
    idempotencyKey: KEY,
    ...overrides,
  };
}

/** Raw text, because Mailjet's ids exceed 2^53 and a JS number literal would round the fixture itself. */
const SUCCESS_TEXT =
  '{"Messages":[{"Status":"success","To":[{"Email":"person@example.com","MessageUUID":"u-1","MessageID":1152921512345678901,"MessageHref":"x"}]}]}';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

interface LogRecord {
  [column: string]: unknown;
}

async function rows(): Promise<LogRecord[]> {
  return (await db.prepare('SELECT * FROM email_log ORDER BY id').all<LogRecord>()).results;
}

/** The one row a test expects, failing the test rather than the type checker when it is absent. */
async function onlyRow(): Promise<LogRecord> {
  const all = await rows();
  expect(all).toHaveLength(1);
  return all[0] as LogRecord;
}

let fetchMock: ReturnType<typeof vi.fn>;
let consoleError: ReturnType<typeof vi.spyOn>;

function stubFetch(impl: (url: string, init: RequestInit) => Promise<Response> | Response): void {
  fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => impl(String(url), init ?? {}));
  vi.stubGlobal('fetch', fetchMock);
}

beforeEach(async () => {
  await db.prepare('DROP TABLE IF EXISTS email_log').run();
  await db.batch(statements(migration0021).map((sql) => db.prepare(sql)));
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  stubFetch(() => new Response(SUCCESS_TEXT));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the request to Mailjet', () => {
  it('posts once to the v3.1 send URL with a Basic header built from the two secrets', async () => {
    const result = await sendMail(db, SECRETS, input());

    expect(result.status).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(MAILJET_SEND_URL);
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${btoa(`${API_KEY}:${SECRET_KEY}`)}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('never carries either secret in the URL or the body', async () => {
    await sendMail(db, SECRETS, input());
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    for (const secret of [API_KEY, SECRET_KEY, btoa(`${API_KEY}:${SECRET_KEY}`)]) {
      expect(url).not.toContain(secret);
      expect(String(init.body)).not.toContain(secret);
    }
  });

  it('sends From as the role address, To as the recipient, a Subject, and BOTH TextPart and HTMLPart', async () => {
    await sendMail(db, SECRETS, input());
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { Messages: Record<string, unknown>[] };

    expect(body.Messages).toHaveLength(1);
    const message = body.Messages[0] as Record<string, unknown>;
    expect(message.From).toEqual({ Email: 'notices@eisora.syn-forge.com', Name: 'Eisora' });
    expect(MAIL_FROM.Email).toBe('notices@eisora.syn-forge.com');
    expect(message.To).toEqual([{ Email: 'person@example.com' }]);
    expect(typeof message.Subject).toBe('string');
    expect((message.Subject as string).length).toBeGreaterThan(0);
    expect((message.TextPart as string).length).toBeGreaterThan(0);
    expect((message.HTMLPart as string).length).toBeGreaterThan(0);
  });
});

describe('what counts as sent', () => {
  it('a success answer settles the row sent with the exact provider message id', async () => {
    // Mailjet ids exceed 2^53; the id is read from the raw text so it is not rounded.
    const result = await sendMail(db, SECRETS, input());

    expect(result).toEqual({ status: 'sent', messageId: '1152921512345678901' });
    const row = await onlyRow();
    expect(row).toMatchObject({
      status: 'sent',
      provider_message_id: '1152921512345678901',
      error: null,
      tenant_id: TENANT,
      template: 'key-added',
      recipient: 'person@example.com',
    });
    expect(row.settled_at).not.toBeNull();
  });

  it('a 200 whose Messages[0].Status is "error" is a FAILED result and a failed log row', async () => {
    stubFetch(() =>
      json({
        Messages: [
          {
            Status: 'error',
            Errors: [
              {
                ErrorIdentifier: 'abc-123',
                ErrorCode: 'mj-0013',
                StatusCode: 400,
                ErrorMessage: 'Invalid email person@example.com',
                ErrorRelatedTo: ['To'],
              },
            ],
          },
        ],
      }),
    );
    const result = await sendMail(db, SECRETS, input());

    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.reason).toBe('refused');
      expect(result.error).toContain('mj-0013');
      expect(result.error).toContain('recipient refused');
      // The provider's message text can echo the address; only identifiers are kept.
      expect(result.error).not.toContain('person@example.com');
    }
    const row = await onlyRow();
    expect(row.status).toBe('failed');
    expect(row.provider_message_id).toBeNull();
    expect(String(row.error)).toContain('mj-0013');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a 200 with no readable Messages[0] is not a send either', async () => {
    stubFetch(() => json({ nothing: true }));
    const result = await sendMail(db, SECRETS, input());
    expect(result.status).toBe('failed');
    expect((await onlyRow()).status).toBe('failed');
  });
});

describe('one attempt, no throw', () => {
  it('a provider 500 is a failed result with exactly one fetch and no throw', async () => {
    stubFetch(() => json({ ErrorIdentifier: 'id-9', ErrorCode: 'mj-0003', StatusCode: 500 }, 500));
    const result = await sendMail(db, SECRETS, input());

    expect(result).toMatchObject({ status: 'failed', reason: 'unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const row = await onlyRow();
    expect(row.status).toBe('failed');
    expect(String(row.error)).toContain('unavailable');
    expect(String(row.error)).toContain('HTTP 500');
  });

  it('a 4xx refusal is classified as refused, not as provider-down', async () => {
    stubFetch(() => json({ ErrorIdentifier: 'id-1', ErrorCode: 'mj-0001', StatusCode: 401 }, 401));
    const result = await sendMail(db, SECRETS, input());
    expect(result).toMatchObject({ status: 'failed', reason: 'refused' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a network throw is a failed result with one fetch', async () => {
    stubFetch(() => {
      throw new TypeError('connection reset');
    });
    const result = await sendMail(db, SECRETS, input());

    expect(result).toMatchObject({ status: 'failed', reason: 'unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await onlyRow()).status).toBe('failed');
  });

  it('a timeout is a failed result with one fetch', async () => {
    stubFetch(() => Promise.reject(new DOMException('The operation timed out', 'TimeoutError')));
    const result = await sendMail(db, SECRETS, input());

    expect(result).toMatchObject({ status: 'failed', reason: 'unavailable', error: 'timeout' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((await onlyRow()).error)).toBe('unavailable: timeout');
  });

  it('a failure is console.error, never an exception, and the key stays spent', async () => {
    stubFetch(() => json({}, 503));
    await expect(sendMail(db, SECRETS, input())).resolves.toMatchObject({ status: 'failed' });
    expect(consoleError).toHaveBeenCalled();

    // No retry: the same key now answers duplicate and does not call the provider again.
    await expect(sendMail(db, SECRETS, input())).resolves.toEqual({ status: 'duplicate' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a log that cannot be written sends nothing and does not throw', async () => {
    await db.prepare('DROP TABLE email_log').run();
    const result = await sendMail(db, SECRETS, input());
    expect(result).toMatchObject({ status: 'failed', reason: 'log' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('refused before any fetch', () => {
  it.each([
    ['both secrets missing', {}],
    ['the API key missing', { MAILJET_SECRET_KEY: SECRET_KEY }],
    ['the secret key missing', { MAILJET_API_KEY: API_KEY }],
    ['a secret empty', { MAILJET_API_KEY: '', MAILJET_SECRET_KEY: SECRET_KEY }],
  ])('%s is a failed result, no fetch, no row', async (_name, secrets) => {
    // The type says both secrets exist; these cases are the runtime guard for a deployment that lacks them.
    const result = await sendMail(db, secrets as MailEnv, input());
    expect(result).toMatchObject({ status: 'failed', reason: 'config' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it('missing secrets do not spend the key: the same key sends once they are set', async () => {
    await sendMail(db, {} as MailEnv, input());
    await expect(sendMail(db, SECRETS, input())).resolves.toMatchObject({ status: 'sent' });
  });

  it.each([
    '',
    'plain',
    'a@b',
    'a b@example.com',
    'a@example.com\r\nBcc: x@example.com',
    '<a@example.com>',
    '@example.com',
  ])('a bad recipient (%j) is a failed result, no fetch, no row', async (to) => {
    expect(isMailAddress(to)).toBe(false);
    const result = await sendMail(db, SECRETS, input({ to }));
    expect(result).toMatchObject({ status: 'failed', reason: 'recipient' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it('an unknown template is a failed result, not an exception', async () => {
    const result = await sendMail(db, SECRETS, input({ template: 'nope' as 'key-added' }));
    expect(result).toMatchObject({ status: 'failed', reason: 'config' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a var the template does not declare is refused before anything is claimed', async () => {
    const vars = { endpoint: ENDPOINT, apiKey: API_KEY } as unknown as { endpoint: string };
    const result = await sendMail(db, SECRETS, input({ vars }));
    expect(result).toMatchObject({ status: 'failed', reason: 'config' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it('a missing var is refused too', async () => {
    const result = await sendMail(db, SECRETS, input({ vars: {} as { endpoint: string } }));
    expect(result).toMatchObject({ status: 'failed', reason: 'config' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the mutex', () => {
  it('a second send with the same key does NOT call the provider and answers duplicate', async () => {
    await expect(sendMail(db, SECRETS, input())).resolves.toMatchObject({ status: 'sent' });
    await expect(sendMail(db, SECRETS, input())).resolves.toEqual({ status: 'duplicate' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await rows()).toHaveLength(1);
  });

  it('two concurrent sends of one key make one provider call', async () => {
    const results = await Promise.all([sendMail(db, SECRETS, input()), sendMail(db, SECRETS, input())]);
    expect(results.map((result) => result.status).sort()).toEqual(['duplicate', 'sent']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('the same key for another tenant is a different message', async () => {
    await sendMail(db, SECRETS, input());
    await expect(sendMail(db, SECRETS, input({ tenantId: 'tenant-other' }))).resolves.toMatchObject({
      status: 'sent',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('the key-added and key-removed copy', () => {
  it('states the retention number and the endpoint it was given, and neither secret nor tenant id', async () => {
    await sendMail(db, SECRETS, input());
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const message = (JSON.parse(String(init.body)) as { Messages: Record<string, string>[] }).Messages[0] as Record<
      string,
      string
    >;

    for (const part of [message.TextPart, message.HTMLPart]) {
      expect(part).toContain(`${RETENTION_DAYS} days`);
      expect(part).toContain(ENDPOINT);
      expect(part).not.toContain(API_KEY);
      expect(part).not.toContain(SECRET_KEY);
      expect(part).not.toContain(TENANT);
    }
    expect(message.Subject).not.toContain(TENANT);
    expect(message.TextPart).toContain('Disconnect Zotero key');
  });

  it('key-added promises deletion without promising completeness, in both parts', () => {
    // "every stored copy" is a guarantee `deleteTenantCopies` refuses to make: it
    // stops at a page cap and logs that more may remain. key-removed was corrected
    // on its own and this one kept the sentence, so the rule is stated for both.
    const rendered = keyAdded.render({ endpoint: ENDPOINT });
    for (const part of [rendered.text, rendered.html]) {
      expect(part).toContain('the copies of your files Eisora stored');
      expect(part).not.toContain('every stored copy');
      expect(part).not.toMatch(/\ball (your|of your) copies\b/i);
    }
  });

  it('is a service message in plain words: no exclamation mark, no remote asset, no unsubscribe link', () => {
    const rendered = keyAdded.render({ endpoint: ENDPOINT });
    expect(keyAdded.class).toBe('service');
    for (const part of [rendered.subject, rendered.text, rendered.html.replace('<!doctype html>', '')]) {
      expect(part).not.toContain('!');
      expect(part).not.toMatch(/<img|<link|<script|url\(|unsubscribe/i);
    }
  });

  it('key-removed says what is deleted and what remains, takes no vars and names the dashboard label', async () => {
    const rendered = keyRemoved.render({});
    expect(keyRemoved.class).toBe('service');
    expect(keyRemoved.vars).toEqual([]);
    for (const part of [rendered.text, rendered.html]) {
      expect(part).toContain('Eisora deleted the copies of your files it had stored');
      expect(part).not.toContain('every stored copy');
      expect(part).toContain('anything you have paid for is still on it');
      expect(part).toContain('Connect this key');
    }
    expect(rendered.text).not.toMatch(/unsubscribe|!/i);
    await expect(
      sendMail(db, SECRETS, {
        tenantId: TENANT,
        to: 'person@example.com',
        template: 'key-removed',
        vars: {},
        idempotencyKey: 'key-removed:1',
      }),
    ).resolves.toMatchObject({ status: 'sent' });
  });

  it('escapes the endpoint in the HTML part and refuses a non-address endpoint', () => {
    expect(() => keyAdded.render({ endpoint: 'javascript:alert(1)' })).toThrow();
    expect(keyAdded.render({ endpoint: 'https://x.test/a?b=1&c=<2>' }).html).toContain('b=1&amp;c=&lt;2&gt;');
  });
});

describe('the notice that the legal pages changed', () => {
  const rendered = policyUpdated.render({ changedOn: '21 December 2026' });

  it('names both pages every time, whichever one moved', () => {
    expect(policyUpdated.class).toBe('service');
    expect(policyUpdated.vars).toEqual(['changedOn']);
    for (const part of [rendered.text, rendered.html.replace('<!doctype html>', '')]) {
      expect(part).toContain('privacy policy and terms of service');
      expect(part).toContain('21 December 2026');
      // Both addresses ride on their own slip, so one message serves every change.
      expect(part).toContain('https://eisora.syn-forge.com/privacy');
      expect(part).toContain('https://eisora.syn-forge.com/terms');
      expect(part).toContain('Nothing here needs doing');
      // A notice about an agreement is not marketing: no leaving, no selling, no shout.
      expect(part).not.toMatch(/unsubscribe|!/i);
    }
  });

  it('does not summarise the change, because a summary would be a second copy of the page', () => {
    // The one thing that must never come back: a sentence describing what changed.
    // It is the sentence that goes stale while the page is corrected.
    expect(rendered.text).toContain('Thank you for being someone who reads this');
    expect(rendered.text).toContain('word for word');
    for (const forbidden of ['now records', 'we have added', 'no longer', 'this update says']) {
      expect(rendered.text.toLowerCase()).not.toContain(forbidden);
    }
  });

  it('points at the two landing pages and nowhere else', () => {
    expect(POLICY_PAGES).toEqual(['https://eisora.syn-forge.com/privacy', 'https://eisora.syn-forge.com/terms']);
    expect(rendered.html.match(/word-break:break-all/g) ?? []).toHaveLength(2);
  });
});

describe('the account-deletion farewell (#334)', () => {
  const rendered = farewell.render({ deletedOn: '1 January 2027' });

  it('is a service message that declares exactly its one var', () => {
    expect(farewell.class).toBe('service');
    expect(farewell.vars).toEqual(['deletedOn']);
  });

  it('says the date once, the grace days from the constant, what stays and how to cancel', () => {
    expect(rendered.subject).toBe('Your Eisora account is scheduled for deletion');
    expect(rendered.text).toContain('1 January 2027');
    expect(rendered.text).toContain(`${ACCOUNT_DELETION_GRACE_DAYS}-day grace period`);
    expect(rendered.text).toContain('choose Cancel deletion');
    expect(rendered.text).toContain('stay anonymously');
    expect(rendered.text).toContain('goodbye for now');
  });

  it('marks the line for a request the reader did not make', () => {
    expect(rendered.html).toMatch(/If this was not you/);
    expect(rendered.html.match(new RegExp(`background-color:${marker}`, 'g'))).toHaveLength(1);
  });

  it('is warm without a shout, an unsubscribe line, a footer or a reply invitation', () => {
    for (const part of [rendered.subject, rendered.text, rendered.html.replace('<!doctype html>', '')]) {
      expect(part).not.toContain('!');
      expect(part).not.toMatch(
        /unsubscribe|manage (your )?(email|preferences)|\breply\b|get in touch|write to us|donate again|upgrade/i,
      );
    }
    expect(rendered.html).not.toMatch(/<img|<link|<script|url\(/i);
    expect(rendered.html).not.toMatch(/<footer/i);
    expect(rendered.text).toContain('We’re sorry to see you go.');
    expect(rendered.text).toContain('Take care');
  });

  it('refuses an empty or machine-form date before anything is claimed', async () => {
    expect(() => farewell.render({ deletedOn: '' })).toThrow();
    expect(() => farewell.render({ deletedOn: '2027-01-01' })).toThrow();
    await expect(
      sendMail(db, SECRETS, {
        tenantId: 'account:42',
        to: 'person@example.com',
        template: 'farewell',
        vars: { deletedOn: '2027-01-01' },
        idempotencyKey: 'farewell:1',
      }),
    ).resolves.toMatchObject({ status: 'failed', reason: 'config' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });
});

describe('the two notices that are also mailed (#138)', () => {
  // `notice-mail.ts` holds the instant and spells it; these fixtures are what the template
  // receives, which is words. The ISO form stays here as the thing that gets refused.
  const RESET = '20 December 2026 at 00:00 UTC';
  const ISO_RESET = '2026-12-20T00:00:00.000Z';
  const spent = allowanceSpent.render({ resetAt: RESET });
  const ending = boostEnding.render({ endsOn: '26 December 2026' });
  const both = [
    ['allowance-spent', allowanceSpent, spent],
    ['boost-ending', boostEnding, ending],
  ] as const;

  it('are service messages that declare exactly their one var', () => {
    expect(allowanceSpent.class).toBe('service');
    expect(allowanceSpent.vars).toEqual(['resetAt']);
    expect(boostEnding.class).toBe('service');
    expect(boostEnding.vars).toEqual(['endsOn']);
  });

  it('are recognisable from the subject alone', () => {
    expect(spent.subject).toBe('Your Eisora allowance for today is used up');
    expect(ending.subject).toBe('Your Eisora donor boost is ending');
  });

  it('say the one fact each exists for, with the date as it was given', () => {
    expect(spent.text).toContain(`Until ${RESET}, its calls to your library will be refused.`);
    expect(spent.text).toContain('Nothing is wrong with your account or your Zotero key');
    expect(ending.text).toContain(
      'Your donor boost ends on 26 December 2026. After that, your limits return to the base rate.',
    );
    // The date is the fact; a countdown beside it would be a second way to be wrong.
    expect(ending.text).not.toMatch(/\b(days?|hours?|tomorrow|today)\b/i);
  });

  it('obey the copy rules: no shout, no unsubscribe, no footer, no reply invitation, no offer, nothing remote', () => {
    for (const [, , rendered] of both) {
      for (const part of [rendered.subject, rendered.text, rendered.html.replace('<!doctype html>', '')]) {
        expect(part).not.toContain('!');
        expect(part).not.toMatch(
          /unsubscribe|manage (your )?(email|preferences)|\breply\b|get in touch|write to us|donate again|upgrade/i,
        );
      }
      expect(rendered.html).not.toMatch(/<img|<link|<script|url\(/i);
      expect(rendered.html).not.toMatch(/<footer/i);
      expect((rendered.html.match(new RegExp(`background-color:${marker}`, 'g')) ?? []).length).toBeLessThanOrEqual(1);
    }
  });

  it('are written on the same paper, with every colour a palette hex', () => {
    const allowed = new Set([paper, paperOld, desk, deskDeep, ink, inkSoft, redPen, marker, manila]);
    for (const [, , rendered] of both) {
      expect(rendered.html).toContain(`background-color:${paper}`);
      expect(rendered.html).toContain(`background-color:${manila}`);
      expect(rendered.html).toContain(`font-family:${serif}`);
      const hexes = rendered.html.match(/#[0-9a-f]{6}\b/gi) ?? [];
      expect(hexes.length).toBeGreaterThan(0);
      for (const hex of hexes) expect(allowed.has(hex.toLowerCase()), hex).toBe(true);
    }
  });

  it('carry the same words in the text part as in the HTML part, undecorated', () => {
    for (const [, , rendered] of both) {
      expect(rendered.text).not.toMatch(/<[a-z/]/i);
      for (const sentence of rendered.text
        .split('\n\n')
        .map((line) => line.trim())
        .filter(Boolean)) {
        expect(rendered.html).toContain(escapeHtml(sentence));
      }
    }
  });

  it('refuse a var that is not what it says, so a bad call fails before anything is claimed', async () => {
    expect(() => allowanceSpent.render({ resetAt: '' })).toThrow();
    // The template refuses the machine form on purpose: a date it has to spell is a date the
    // caller should have spelled, and a bare `2026-12-26` in a letter is the defect the
    // token-created mail was corrected for.
    expect(() => boostEnding.render({ endsOn: '' })).toThrow();
    expect(() => boostEnding.render({ endsOn: '2026-12-26' })).toThrow();
    expect(() => allowanceSpent.render({ resetAt: ISO_RESET })).toThrow();
    await expect(
      sendMail(db, SECRETS, {
        tenantId: TENANT,
        to: 'person@example.com',
        template: 'boost-ending',
        vars: { endsOn: '' },
        idempotencyKey: 'notice:boost:86400000:1',
      }),
    ).resolves.toMatchObject({ status: 'failed', reason: 'config' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it('are registered, and go out through the one entry point with their own subjects', async () => {
    const sent = await sendMail(db, SECRETS, {
      tenantId: TENANT,
      to: 'person@example.com',
      template: 'allowance-spent',
      vars: { resetAt: RESET },
      idempotencyKey: 'notice:usage:100:2026-12-19',
    });
    expect(sent).toMatchObject({ status: 'sent' });
    const message = (
      JSON.parse(String(((fetchMock.mock.calls[0]?.[1] ?? {}) as RequestInit).body)) as {
        Messages: { Subject: string; TextPart: string }[];
      }
    ).Messages[0];
    expect(message?.Subject).toBe(spent.subject);
    expect(message?.TextPart).toBe(spent.text);
  });
});

describe('the paper every message is written on', () => {
  const added = keyAdded.render({ endpoint: ENDPOINT });
  const removed = keyRemoved.render({});
  const created = tokenCreated.render({ label: 'Claude Desktop' });
  const revoked = tokenRevoked.render({});
  const policy = policyUpdated.render({ changedOn: '21 December 2026' });
  const goodbye = farewell.render({ deletedOn: '1 January 2027' });
  const messages = [added, removed, created, revoked, policy, goodbye];
  const theMark = new RegExp(
    `background-color:${marker}[^>]*>(If this was not you|The key itself stays valid|If you did not revoke it|Nothing here needs doing)`,
  );

  it('is the sheet the product uses: paper on a desk, in ink, in its own serif', () => {
    for (const rendered of messages) {
      expect(rendered.html).toContain(`background-color:${paper}`);
      expect(rendered.html).toContain(`background-color:${desk}`);
      expect(rendered.html).toContain(`color:${ink}`);
      expect(rendered.html).toContain(`background-color:${manila}`);
      expect(rendered.html).toContain(`max-width:${CARD_WIDTH_PX}px`);
      expect(rendered.html).toContain(`font-family:${serif}`);
      expect(rendered.html).toContain('content="light"');
    }
  });

  it('marks exactly one sentence in every message, and it is the line about a change the reader may not have made', () => {
    for (const rendered of messages) {
      expect(rendered.html.match(new RegExp(`background-color:${marker}`, 'g'))).toHaveLength(1);
      expect(rendered.html).toMatch(theMark);
    }
  });

  it('carries the same words in the text part, undecorated', () => {
    for (const rendered of messages) {
      expect(rendered.text).not.toMatch(/<[a-z/]/i);
      for (const sentence of rendered.text
        .split('\n\n')
        .map((line) => line.trim())
        .filter(Boolean)) {
        expect(rendered.html).toContain(escapeHtml(sentence));
      }
    }
  });

  it('writes no colour of its own: every hex in the output is one the palette owns', () => {
    // Asserted on the rendered message rather than on the source: workerd's
    // `node:fs` cannot read this tree, and the output is the thing a reader gets.
    // A template that hard-codes a colour outside the palette fails here; one that
    // hard-codes a palette colour would pass, which is why `palette.ts` says it is
    // the only place a mail colour is written.
    const allowed = new Set([paper, paperOld, desk, deskDeep, ink, inkSoft, redPen, marker, manila]);
    for (const rendered of messages) {
      const hexes = rendered.html.match(/#[0-9a-f]{6}\b/gi) ?? [];
      expect(hexes.length).toBeGreaterThan(0);
      for (const hex of hexes) expect(allowed.has(hex.toLowerCase()), hex).toBe(true);
    }
  });
});

describe('what the log row holds', () => {
  it('stores identifiers and an outcome, and no subject, body, secret or var', async () => {
    await sendMail(db, SECRETS, input());
    const row = await onlyRow();

    expect(Object.keys(row).sort()).toEqual(
      [
        'created_at',
        'error',
        'id',
        'idempotency_key',
        'provider_message_id',
        'recipient',
        'settled_at',
        'status',
        'template',
        'tenant_id',
      ].sort(),
    );
    const rendered = keyAdded.render({ endpoint: ENDPOINT });
    const stored = JSON.stringify(row);
    expect(stored).not.toContain(rendered.subject);
    expect(stored).not.toContain(ENDPOINT);
    expect(stored).not.toContain(API_KEY);
    expect(stored).not.toContain(SECRET_KEY);
  });

  it('reads back through the repository as the same row', async () => {
    await sendMail(db, SECRETS, input());
    const row = await new EmailLogRepository(db).byKey(TENANT, 'key-added', KEY);
    expect(row).toMatchObject({ status: 'sent', providerMessageId: '1152921512345678901' });
  });

  it('never writes the API key or the secret to the console', async () => {
    stubFetch(() => json({ ErrorCode: 'mj-0001', StatusCode: 401 }, 401));
    await sendMail(db, SECRETS, input());
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).not.toContain(API_KEY);
    expect(logged).not.toContain(SECRET_KEY);
    expect(logged).not.toContain('person@example.com');
  });
});
