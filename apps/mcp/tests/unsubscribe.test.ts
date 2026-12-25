import {
  CONSENT_REFUSAL_MISSING,
  CONSENT_REFUSAL_WITHDRAWN,
  EmailConsentRepository,
  MAILJET_SEND_URL,
  sendMail,
  sendMailWithDefinition,
  UNSUBSCRIBE_CONFIRM_ACTION,
  UNSUBSCRIBE_CONFIRM_TEXT,
  UNSUBSCRIBE_DONE_TEXT,
  UNSUBSCRIBE_FOOTER_LABEL,
  UNSUBSCRIBE_FOOTER_TEXT,
  UNSUBSCRIBE_PATH,
  unsubscribeTokenHash,
} from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import migration0027 from '../../../packages/core/migrations/0027_email_consent.sql?raw';
import { compose } from '../../../packages/core/src/mail-templates/shared';
import worker from '../src/index';
import { TEST_ENV } from './helpers/isolation';

/**
 * Issue #136 acceptance, through the real Worker and the one mailer: a removal link ends the
 * `marketing` class for its address, a later attempt to send that class is refused, logged with the
 * named refusal and calls no provider, while a transactional message still arrives afterwards.
 *
 * The marketing definition lives here, not in the production registry: the product has no
 * non-transactional template yet, and the class rules must be exercisable without inventing customer
 * copy. `sendMailWithDefinition` is the same shared path `sendMail` takes after its registry lookup.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const DB = TEST_ENV.DB;
const SECRETS = { MAILJET_API_KEY: 'mj-public-key-0123456789', MAILJET_SECRET_KEY: 'mj-private-secret-abcdef' };
const ADDRESS = 'reader@example.com';
const TENANT = 'tenant-consent';
const ORIGIN = 'https://mcp.example.test';
const GRANTED_AT = Date.parse('2026-12-24T00:00:00.000Z');
const CHECKBOX_TEXT = 'Send me news and updates from Eisora.';
const SUCCESS =
  '{"Messages":[{"Status":"success","To":[{"Email":"reader@example.com","MessageID":1152921512345678901,"MessageUUID":"u-1"}]}]}';

const announcement = {
  class: 'marketing' as const,
  vars: ['message'] as const,
  render(vars: { message: string }) {
    if (typeof vars.message !== 'string' || vars.message.trim() === '') throw new Error('fixture needs a message');
    return compose('News from Eisora', [vars.message]);
  },
};

const consent = new EmailConsentRepository(DB);

let mailjet: ReturnType<typeof vi.fn>;
let consoleError: ReturnType<typeof vi.spyOn>;

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

function env(): Env {
  return { ...(TEST_ENV as unknown as Record<string, unknown>), ...SECRETS } as unknown as Env;
}

function stubMailjet(): void {
  mailjet = vi.fn(async () => new Response(SUCCESS));
  vi.stubGlobal('fetch', mailjet);
}

function sentBody(call = 0): { From: unknown; To: unknown; Subject: string; TextPart: string; HTMLPart: string } {
  const [, init] = mailjet.mock.calls[call] as [string, RequestInit];
  const body = JSON.parse(String(init.body)) as { Messages: Record<string, unknown>[] };
  return body.Messages[0] as { From: unknown; To: unknown; Subject: string; TextPart: string; HTMLPart: string };
}

function marketing(key: string) {
  return sendMailWithDefinition(DB, SECRETS, announcement, {
    tenantId: TENANT,
    to: ADDRESS,
    template: 'marketing-fixture',
    vars: { message: 'A note about something new in Eisora.' },
    idempotencyKey: key,
    unsubscribeBase: ORIGIN,
  });
}

function grant(): Promise<unknown> {
  return consent.record({
    address: ADDRESS,
    mailClass: 'marketing',
    decision: 'granted',
    at: GRANTED_AT,
    shownText: CHECKBOX_TEXT,
  });
}

function unsubscribeRequest(path: string, method: 'GET' | 'POST' = 'GET'): Request {
  return new Request(new URL(path, ORIGIN), { method });
}

beforeEach(async () => {
  await DB.batch([
    DB.prepare('DROP TABLE IF EXISTS email_unsubscribe_tokens'),
    DB.prepare('DROP TABLE IF EXISTS email_consent'),
    DB.prepare('DROP TABLE IF EXISTS email_log'),
  ]);
  await DB.batch([...statements(migration0021), ...statements(migration0027)].map((sql) => DB.prepare(sql)));
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  stubMailjet();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the acceptance: leave from the link, then the class is refused', () => {
  it('ends the class for its address, refuses the next marketing send with a named logged refusal, and still sends a transactional message', async () => {
    await grant();

    // The message that carries the removal link goes out with the footer appended by the mailer.
    await expect(marketing('marketing:1')).resolves.toEqual({ status: 'sent', messageId: '1152921512345678901' });
    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(String(mailjet.mock.calls[0]?.[0])).toBe(MAILJET_SEND_URL);
    const first = sentBody(0);
    for (const part of [first.TextPart, first.HTMLPart]) {
      expect(part).toContain(UNSUBSCRIBE_FOOTER_TEXT);
      expect(part).toContain(UNSUBSCRIBE_FOOTER_LABEL);
    }
    const link = /https:\/\/mcp\.example\.test\/email\/unsubscribe\/(zmcpu_[A-Za-z0-9_-]{43})/.exec(first.TextPart);
    expect(link).not.toBeNull();
    const token = link?.[1] as string;
    const path = `${UNSUBSCRIBE_PATH}${token}`;

    // Only the hash is stored, with the canonical address and class; the token itself never is.
    const stored = await DB.prepare('SELECT * FROM email_unsubscribe_tokens').all<Record<string, unknown>>();
    expect(stored.results).toHaveLength(1);
    expect(JSON.stringify(stored.results)).not.toContain(token);
    expect(stored.results[0]).toMatchObject({
      token_hash: await unsubscribeTokenHash(token),
      address: ADDRESS,
      mail_class: 'marketing',
    });

    // Opening the link shows the confirmation page and changes nothing until the button is pressed.
    const confirm = await worker.fetch(unsubscribeRequest(path, 'GET'), env(), CTX);
    expect(confirm.status).toBe(200);
    expect(confirm.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const confirmBody = await confirm.text();
    expect(confirmBody).toContain(UNSUBSCRIBE_CONFIRM_TEXT);
    expect(confirmBody).toContain(UNSUBSCRIBE_CONFIRM_ACTION);
    expect(confirmBody).not.toContain(ADDRESS);
    expect(await consent.find(ADDRESS, 'marketing')).toMatchObject({ decision: 'granted', decidedAt: GRANTED_AT });

    // The POST is the unsubscribe taken from the link: sessionless, no bearer, no tenant.
    const taken = await worker.fetch(unsubscribeRequest(path, 'POST'), env(), CTX);
    expect(taken.status).toBe(200);
    const takenBody = await taken.text();
    expect(takenBody).toContain(UNSUBSCRIBE_DONE_TEXT);
    expect(takenBody).not.toContain(ADDRESS);
    const after = await consent.find(ADDRESS, 'marketing');
    expect(after).toMatchObject({ decision: 'withdrawn', shownText: UNSUBSCRIBE_CONFIRM_TEXT });
    expect(after?.decidedAt).not.toBe(GRANTED_AT);
    expect(after?.decidedAt).toBeGreaterThan(GRANTED_AT);

    // The next attempt to send that class is refused, logged with the named reason, and calls no provider.
    const refused = await marketing('marketing:2');
    expect(refused).toEqual({ status: 'failed', reason: 'consent', error: CONSENT_REFUSAL_WITHDRAWN });
    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(`mail: consent: ${CONSENT_REFUSAL_WITHDRAWN}`);
    const rows = await DB.prepare('SELECT template, idempotency_key, status, error FROM email_log ORDER BY id').all<{
      template: string;
      idempotency_key: string;
      status: string;
      error: string | null;
    }>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results[1]).toMatchObject({
      template: 'marketing-fixture',
      idempotency_key: 'marketing:2',
      status: 'failed',
      error: `consent: ${CONSENT_REFUSAL_WITHDRAWN}`,
    });

    // A transactional service message still arrives afterwards: leaving the list is not leaving the product.
    const transactional = await sendMail(DB, SECRETS, {
      tenantId: TENANT,
      to: ADDRESS,
      template: 'key-added',
      vars: { endpoint: 'https://mcp.example.test/mcp' },
      idempotencyKey: 'key-added:1',
    });
    expect(transactional).toMatchObject({ status: 'sent' });
    expect(mailjet).toHaveBeenCalledTimes(2);
    const keyMail = sentBody(1);
    expect(keyMail.TextPart).toContain('Your Zotero key is connected to Eisora');
    expect(keyMail.TextPart).not.toContain(UNSUBSCRIBE_FOOTER_TEXT);
    expect(keyMail.HTMLPart).not.toContain(UNSUBSCRIBE_PATH);
  });
});

describe('the refusal to send non-transactional mail without a granted record', () => {
  it('refuses an address with no record, logs the named refusal and spends no provider call', async () => {
    const result = await marketing('marketing:missing');

    expect(result).toEqual({ status: 'failed', reason: 'consent', error: CONSENT_REFUSAL_MISSING });
    expect(mailjet).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(`mail: consent: ${CONSENT_REFUSAL_MISSING}`);
    const row = await DB.prepare('SELECT status, error FROM email_log WHERE idempotency_key = ?')
      .bind('marketing:missing')
      .first<{ status: string; error: string | null }>();
    expect(row).toEqual({ status: 'failed', error: `consent: ${CONSENT_REFUSAL_MISSING}` });
  });

  it('refuses a withdrawn record even before any link is clicked again', async () => {
    await grant();
    await consent.record({
      address: ADDRESS,
      mailClass: 'marketing',
      decision: 'withdrawn',
      at: GRANTED_AT + 1,
      shownText: UNSUBSCRIBE_CONFIRM_TEXT,
    });

    await expect(marketing('marketing:withdrawn')).resolves.toEqual({
      status: 'failed',
      reason: 'consent',
      error: CONSENT_REFUSAL_WITHDRAWN,
    });
    expect(mailjet).not.toHaveBeenCalled();
  });

  it('does not add a footer or require a removal base for transactional mail', async () => {
    await expect(
      sendMail(DB, SECRETS, {
        tenantId: TENANT,
        to: ADDRESS,
        template: 'key-removed',
        vars: {},
        idempotencyKey: 'key-removed:1',
      }),
    ).resolves.toMatchObject({ status: 'sent' });
    const body = sentBody(0);
    expect(body.TextPart).not.toContain(UNSUBSCRIBE_FOOTER_TEXT);
    expect(body.HTMLPart).not.toContain(UNSUBSCRIBE_PATH);
  });

  it('refuses a non-transactional template without an unsubscribe base before claiming anything', async () => {
    await grant();
    const result = await sendMailWithDefinition(DB, SECRETS, announcement, {
      tenantId: TENANT,
      to: ADDRESS,
      template: 'marketing-fixture',
      vars: { message: 'A note.' },
      idempotencyKey: 'marketing:no-base',
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'config' });
    expect(mailjet).not.toHaveBeenCalled();
    expect((await DB.prepare('SELECT COUNT(*) AS n FROM email_log').first<{ n: number }>())?.n).toBe(0);
  });
});

describe('the unsubscribe route is sessionless and not an oracle for an address', () => {
  it('shows the same confirmation and done answers for a valid token, an unknown token and a malformed one', async () => {
    await grant();
    await expect(marketing('marketing:oracle')).resolves.toMatchObject({ status: 'sent' });
    const body = sentBody(0);
    const token = /\/email\/unsubscribe\/(zmcpu_[A-Za-z0-9_-]{43})/.exec(body.TextPart)?.[1] as string;

    const validPath = `${UNSUBSCRIBE_PATH}${token}`;
    const unknownPath = `${UNSUBSCRIBE_PATH}${'zmcpu_'}${'A'.repeat(43)}`;
    const malformedPath = `${UNSUBSCRIBE_PATH}not-a-token`;

    const confirmValid = await worker.fetch(unsubscribeRequest(validPath, 'GET'), env(), CTX);
    const confirmValidText = await confirmValid.text();
    const confirmUnknown = await worker.fetch(unsubscribeRequest(unknownPath, 'GET'), env(), CTX);
    const confirmMalformed = await worker.fetch(unsubscribeRequest(malformedPath, 'GET'), env(), CTX);
    expect(confirmUnknown.status).toBe(200);
    expect(confirmMalformed.status).toBe(200);
    expect(await confirmUnknown.text()).toBe(confirmValidText);
    expect(await confirmMalformed.text()).toBe(confirmValidText);

    // The unknown and malformed POSTs answer the same page as the valid POST and change no record.
    const doneValid = await worker.fetch(unsubscribeRequest(validPath, 'POST'), env(), CTX);
    const doneValidText = await doneValid.text();
    const doneUnknown = await worker.fetch(unsubscribeRequest(unknownPath, 'POST'), env(), CTX);
    expect(await doneUnknown.text()).toBe(doneValidText);
    const doneMalformed = await worker.fetch(unsubscribeRequest(malformedPath, 'POST'), env(), CTX);
    expect(await doneMalformed.text()).toBe(doneValidText);
    expect(doneValid.status).toBe(200);
    expect(doneValidText).not.toContain(ADDRESS);
    expect(await DB.prepare('SELECT COUNT(*) AS n FROM email_consent').first<{ n: number }>()).toMatchObject({ n: 1 });
  });

  it('draws the page with DESIGN.md tokens, a circled-word button with hover and focus states, and loads nothing', async () => {
    const response = await worker.fetch(unsubscribeRequest(`${UNSUBSCRIBE_PATH}not-a-token`, 'GET'), env(), CTX);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await response.text();
    for (const token of [
      '#d8d1bd',
      '#f8f5ec',
      '#1d1b18',
      '#bf352b',
      '#25408a',
      '"Libre Caslon Text"',
      '"Reenie Beanie"',
    ]) {
      expect(html).toContain(token);
    }
    for (const retired of ['#ece6d8', '#fbf8f1', '#d8d0be', '#f4efe2', 'font-weight: 600']) {
      expect(html).not.toContain(retired);
    }
    expect(html).toContain('button:hover');
    expect(html).toContain('button:focus-visible');
    expect(html).toContain('prefers-reduced-motion');
    expect(html).not.toMatch(/\sstyle=|<script|<link|<img|@import|url\(|gradient|\son[a-z]+=/i);
    expect(html).toContain('<form method="post" action=""><button type="submit">Stop these emails</button></form>');
  });

  it('forbids framing on every response path: confirmation, done, 405 and 503', async () => {
    const token = `${UNSUBSCRIBE_PATH}zmcpu_${'A'.repeat(43)}`;
    const policy = [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join('; ');
    const responses = {
      confirmation: await worker.fetch(unsubscribeRequest(token, 'GET'), env(), CTX),
      done: await worker.fetch(unsubscribeRequest(token, 'POST'), env(), CTX),
      methodNotAllowed: await worker.fetch(new Request(new URL(token, ORIGIN), { method: 'PUT' }), env(), CTX),
    };
    await DB.prepare('DROP TABLE IF EXISTS email_unsubscribe_tokens').run();
    const unavailable = await worker.fetch(unsubscribeRequest(token, 'POST'), env(), CTX);
    expect(responses.confirmation.status).toBe(200);
    expect(responses.done.status).toBe(200);
    expect(responses.methodNotAllowed.status).toBe(405);
    expect(unavailable.status).toBe(503);
    for (const response of [...Object.values(responses), unavailable]) {
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('content-security-policy')).toBe(policy);
    }
  });

  it('keeps the first withdrawal on a repeated click and allows only GET and POST', async () => {
    await grant();
    await expect(marketing('marketing:repeat')).resolves.toMatchObject({ status: 'sent' });
    const token = /\/email\/unsubscribe\/(zmcpu_[A-Za-z0-9_-]{43})/.exec(sentBody(0).TextPart)?.[1] as string;
    const path = `${UNSUBSCRIBE_PATH}${token}`;

    expect((await worker.fetch(unsubscribeRequest(path, 'POST'), env(), CTX)).status).toBe(200);
    const first = await consent.find(ADDRESS, 'marketing');
    expect((await worker.fetch(unsubscribeRequest(path, 'POST'), env(), CTX)).status).toBe(200);
    expect(await consent.find(ADDRESS, 'marketing')).toEqual(first);

    const other = await worker.fetch(new Request(new URL(path, ORIGIN), { method: 'PUT' }), env(), CTX);
    expect(other.status).toBe(405);
    expect(other.headers.get('allow')).toBe('GET, POST');
  });

  it('answers 503 with Retry-After when the database is unavailable, and names no address', async () => {
    await DB.prepare('DROP TABLE IF EXISTS email_unsubscribe_tokens').run();
    const response = await worker.fetch(
      unsubscribeRequest(`${UNSUBSCRIBE_PATH}zmcpu_${'A'.repeat(43)}`, 'POST'),
      env(),
      CTX,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(await response.text()).not.toContain(ADDRESS);
  });
});
