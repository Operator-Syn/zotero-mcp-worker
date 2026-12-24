import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0021 from '../migrations/0021_email_log.sql?raw';
import { EmailLogRepository } from '../src/email-log';
import { MAILJET_SEND_URL, sendMail } from '../src/mail';
import { keyAdded } from '../src/mail-templates/key-added';
import { welcome } from '../src/mail-templates/welcome';
import { RETENTION_DAYS } from '../src/retention';

/**
 * Issue #249: the welcome. The copy is checked against the constants it is
 * built from, never against a pasted number or address, and the claim is the
 * once-ever rule: two sends under one account's key make one message.
 */

const db = env.DB;
const SECRETS = { MAILJET_API_KEY: 'mj-public-key-0123456789', MAILJET_SECRET_KEY: 'mj-private-secret-abcdef' };
const ENDPOINT = 'https://mcp.example.test/mcp';
const ACCOUNT = 42;
const SUCCESS =
  '{"Messages":[{"Status":"success","To":[{"Email":"person@example.com","MessageUUID":"u-1","MessageID":1152921512345678901}]}]}';

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

function welcomeInput() {
  return {
    tenantId: `account:${ACCOUNT}`,
    to: 'person@example.com',
    template: 'welcome' as const,
    vars: { endpoint: ENDPOINT },
    idempotencyKey: `welcome:${ACCOUNT}`,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  await db.prepare('DROP TABLE IF EXISTS email_log').run();
  await db.batch(statements(migration0021).map((sql) => db.prepare(sql)));
  fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(SUCCESS));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the welcome copy', () => {
  const rendered = welcome.render({ endpoint: ENDPOINT });

  it('is a service message that declares exactly one var, the endpoint', () => {
    expect(welcome.class).toBe('service');
    expect(welcome.vars).toEqual(['endpoint']);
    expect(rendered.subject).toBe('Welcome to Eisora');
  });

  it('carries the endpoint it was given and the retention number, in both parts', () => {
    for (const part of [rendered.text, rendered.html]) {
      expect(part).toContain(ENDPOINT);
      expect(part).toContain(`${RETENTION_DAYS} days`);
    }
  });

  it('says what the assistant will do first, then the three steps in the order a person does them', () => {
    const paragraphs = rendered.text.split('\n\n');
    expect(paragraphs[0]).toMatch(/your assistant can search your Zotero library/);
    expect(paragraphs[0]?.match(/\./g)).toHaveLength(1);
    const at = (needle: RegExp) => rendered.text.search(needle);
    const connect = at(/1\. Connect a Zotero key/);
    const copy = at(/2\. Copy the address below/);
    const add = at(/3\. Add that address as a connector/);
    expect(connect).toBeGreaterThan(-1);
    expect(copy).toBeGreaterThan(connect);
    expect(add).toBeGreaterThan(copy);
    // The address is the last thing in the text part, on its own line, because it is the thing to copy.
    expect(rendered.text.trimEnd().endsWith(ENDPOINT)).toBe(true);
  });

  it('is plain service copy: no exclamation mark, no remote asset, no unsubscribe link, nothing marked', () => {
    for (const part of [rendered.subject, rendered.text, rendered.html.replace('<!doctype html>', '')]) {
      expect(part).not.toContain('!');
      expect(part).not.toMatch(/<img|<link|<script|url\(|unsubscribe/i);
    }
  });

  it('refuses an endpoint that is not an address, and escapes one that is', () => {
    expect(() => welcome.render({ endpoint: 'javascript:alert(1)' })).toThrow();
    expect(welcome.render({ endpoint: 'https://x.test/a?b=1&c=<2>' }).html).toContain('b=1&amp;c=&lt;2&gt;');
  });
});

describe('key-added is no longer a welcome', () => {
  it('does not tell the person what the assistant can do, or count the steps left', () => {
    const rendered = keyAdded.render({ endpoint: ENDPOINT });
    expect(rendered.text).not.toMatch(/\bsearch\b|One step left|All set|welcome/i);
    expect(rendered.text).toContain(ENDPOINT);
  });
});

describe('the welcome through the mailer, before any tenant exists', () => {
  it('sends once under the account claim and answers duplicate afterwards, with no second call', async () => {
    await expect(sendMail(db, SECRETS, welcomeInput())).resolves.toMatchObject({ status: 'sent' });
    await expect(sendMail(db, SECRETS, welcomeInput())).resolves.toEqual({ status: 'duplicate' });
    await expect(sendMail(db, SECRETS, welcomeInput())).resolves.toEqual({ status: 'duplicate' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(MAILJET_SEND_URL);
    const row = await new EmailLogRepository(db).byKey(`account:${ACCOUNT}`, 'welcome', `welcome:${ACCOUNT}`);
    expect(row).toMatchObject({ status: 'sent', recipient: 'person@example.com' });
  });

  it('gives another account its own welcome, and does not spend a tenant key of the same number', async () => {
    await sendMail(db, SECRETS, welcomeInput());
    await expect(sendMail(db, SECRETS, { ...welcomeInput(), tenantId: String(ACCOUNT) })).resolves.toMatchObject({
      status: 'sent',
    });
    await expect(
      sendMail(db, SECRETS, {
        ...welcomeInput(),
        tenantId: 'account:43',
        idempotencyKey: 'welcome:43',
      }),
    ).resolves.toMatchObject({ status: 'sent' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
