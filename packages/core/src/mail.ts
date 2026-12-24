/**
 * The mailer: the one entry point anything in this repository sends mail
 * through, on Mailjet's Send API v3.1, and the send log it writes.
 *
 * `sendMail` renders a registered template, claims the intent in `email_log`
 * (the unique index is the mutex: see `packages/core/docs/07-email-log.md`),
 * makes ONE provider call, settles the row, and returns a result. It never
 * throws and never returns a rejected promise, because an email that cannot be
 * sent must not become a 500 for the sign-in, webhook or tool call that wanted
 * it. There is no retry loop: a second attempt is how a duplicate arrives.
 *
 * The Mailjet trap: a `200` does not mean the message was sent. The answer is
 * `{"Messages":[{"Status":"success"|"error", "To":[{"MessageID",...}], ...}]}`
 * and only `Messages[0].Status === 'success'` is a send. `response.ok` is never
 * the result. The credential travels in the `Authorization` header, built here
 * from the two secrets, and is never put in a URL, logged or returned.
 *
 * `docs/08-mail.md` owns the rules and the consent prerequisite.
 */

import { EmailLogRepository } from './email-log';
import { allowanceSpent } from './mail-templates/allowance-spent';
import { boostEnding } from './mail-templates/boost-ending';
import { keyAdded } from './mail-templates/key-added';
import { keyRemoved } from './mail-templates/key-removed';
import { policyUpdated } from './mail-templates/policy-updated';
import { receipt } from './mail-templates/receipt';
import type { RenderedMail } from './mail-templates/shared';
import { tokenCreated } from './mail-templates/token-created';
import { tokenRevoked } from './mail-templates/token-revoked';
import { welcome } from './mail-templates/welcome';

/** The one place in this repository that names the provider's address; everything else imports it. */
export const MAILJET_SEND_URL = 'https://api.mailjet.com/v3.1/send';
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The sending address. It must match an Active sender on the Mailjet account
 * (`notices@eisora.syn-forge.com`, name "Eisora", on the validated sender
 * domain `eisora.syn-forge.com`): the sender is a validation fact held by the
 * provider, not a request parameter, so it is a constant and no caller names
 * it. Never send as another address, and never as a person's own mailbox.
 */
export const MAIL_FROM = { Email: 'notices@eisora.syn-forge.com', Name: 'Eisora' } as const;

/**
 * `service` is a message the recipient's own action caused (they connected a
 * key, or took one away), or a fact about their own account that the product owes them (the
 * allowance spent, a boost ending, a policy change, a donation received), which is why it
 * carries no unsubscribe link. A message that is neither is a different class and needs its
 * own rules before it exists.
 */
export type MailClass = 'service';

export interface TemplateDefinition<Vars> {
  class: MailClass;
  /** Every var the message reads; any other key, or a missing one, is a programming error. */
  vars: readonly string[];
  render(vars: Vars): RenderedMail;
}

/** The closed set of registered messages, each with the vars it declares. */
export interface TemplateVars {
  welcome: Parameters<typeof welcome.render>[0];
  'key-added': Parameters<typeof keyAdded.render>[0];
  'key-removed': Parameters<typeof keyRemoved.render>[0];
  'token-created': Parameters<typeof tokenCreated.render>[0];
  'token-revoked': Parameters<typeof tokenRevoked.render>[0];
  'policy-updated': Parameters<typeof policyUpdated.render>[0];
  'allowance-spent': Parameters<typeof allowanceSpent.render>[0];
  'boost-ending': Parameters<typeof boostEnding.render>[0];
  receipt: Parameters<typeof receipt.render>[0];
}

export type MailTemplate = keyof TemplateVars;

const TEMPLATES: { [K in MailTemplate]: TemplateDefinition<TemplateVars[K]> } = {
  welcome,
  'key-added': keyAdded,
  'key-removed': keyRemoved,
  'token-created': tokenCreated,
  'token-revoked': tokenRevoked,
  'policy-updated': policyUpdated,
  'allowance-spent': allowanceSpent,
  'boost-ending': boostEnding,
  receipt,
};

export type MailFailureReason =
  /** No credentials set, an unknown template, or vars the template does not declare. Nothing was claimed. */
  | 'config'
  /** The address is not syntactically an email. Nothing was claimed. */
  | 'recipient'
  /** The log could not be written, so the mutex could not be taken. Nothing was sent. */
  | 'log'
  /** The provider answered and refused the message or the address. */
  | 'refused'
  /** Provider 5xx or 429, a network failure, a timeout, or an answer that could not be read. */
  | 'unavailable';

export type MailResult =
  | { status: 'sent'; messageId: string | null }
  | { status: 'duplicate' }
  | { status: 'failed'; reason: MailFailureReason; error: string };

export interface SendMailInput<T extends MailTemplate = MailTemplate> {
  /**
   * The tenant the message is for, or, before one exists, the account: a mail sent at first sign-in (`welcome`)
   * has no tenant yet, so its subject is `account:<id>` (see `docs/07-email-log.md`). The log has no foreign
   * key, so either is a valid claim key, and the prefix keeps the two id spaces from meeting.
   */
  tenantId: string;
  /** Read from `accounts.email` or a table by the caller, never from a request body. */
  to: string;
  template: T;
  vars: TemplateVars[T];
  idempotencyKey: string;
}

/**
 * The two Mailjet secrets, handed in by the caller: this package reads no `env`. A Worker passes its own
 * `env` (which carries both names); a test passes a literal. Optional here because a type cannot see a
 * secret that was never set, and `sendMail` answers `config` for a missing or empty value.
 */
export interface MailEnv {
  MAILJET_API_KEY?: string;
  MAILJET_SECRET_KEY?: string;
}

type Outcome = { ok: true; messageId: string | null } | { ok: false; reason: 'refused' | 'unavailable'; error: string };

/** Syntactic only: one `@`, a dotted domain, no whitespace, quotes, angle brackets or control characters. */
export function isMailAddress(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 254 &&
    /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\.]+$/.test(value)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function bounded(value: string): string {
  return value.length > 200 ? `${value.slice(0, 200)}...` : value;
}

/**
 * What Mailjet's error objects say, reduced to identifiers a support request
 * needs: the code and identifier, never the message text (which can echo the
 * address) and never the whole response.
 */
function errorDetail(errors: unknown): { detail: string; recipient: boolean; serverSide: boolean } {
  const list = Array.isArray(errors) ? errors.map(asRecord).filter((entry) => entry !== null) : [];
  const parts: string[] = [];
  let recipient = false;
  let serverSide = false;
  for (const entry of list) {
    const code = typeof entry.ErrorCode === 'string' ? entry.ErrorCode : null;
    const id = typeof entry.ErrorIdentifier === 'string' ? entry.ErrorIdentifier : null;
    const related = Array.isArray(entry.ErrorRelatedTo) ? entry.ErrorRelatedTo : [];
    if (related.includes('To') || related.includes('Recipients')) recipient = true;
    if (typeof entry.StatusCode === 'number' && entry.StatusCode >= 500) serverSide = true;
    parts.push([code, id].filter((part) => part !== null).join(' '));
  }
  return { detail: parts.filter((part) => part !== '').join('; '), recipient, serverSide };
}

/**
 * Mailjet's ids are 64-bit integers and JSON.parse rounds anything past 2^53,
 * so the id is read from the raw text; `MessageUUID` is the fallback.
 */
function messageIdFrom(text: string, message: Record<string, unknown>): string | null {
  const raw = /"MessageID"\s*:\s*"?(\d+)"?/.exec(text);
  if (raw?.[1] !== undefined) return raw[1];
  const first = Array.isArray(message.To) ? asRecord(message.To[0]) : null;
  return typeof first?.MessageUUID === 'string' ? first.MessageUUID : null;
}

/** One request with a deadline. A network throw or a timeout is a failure value, not an exception. */
async function post(env: Required<MailEnv>, body: unknown): Promise<Outcome> {
  let response: Response;
  try {
    response = await fetch(MAILJET_SEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_SECRET_KEY}`)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { ok: false, reason: 'unavailable', error: timedOut ? 'timeout' : 'network error' };
  }

  let text: string;
  let parsed: Record<string, unknown> | null = null;
  try {
    text = await response.text();
    parsed = asRecord(JSON.parse(text));
  } catch {
    text = '';
  }

  const message = Array.isArray(parsed?.Messages) ? asRecord(parsed.Messages[0]) : null;

  if (!response.ok) {
    const failure = errorDetail(message?.Errors ?? [parsed]);
    const retryable = response.status >= 500 || response.status === 429;
    const detail = failure.detail === '' ? '' : ` ${failure.detail}`;
    const label = !retryable && failure.recipient ? 'recipient refused: ' : '';
    return {
      ok: false,
      reason: retryable ? 'unavailable' : 'refused',
      error: bounded(`${label}HTTP ${response.status}${detail}`),
    };
  }

  // THE TRAP: a 200 is not a send. Only Messages[0].Status === 'success' is.
  if (message === null) {
    return { ok: false, reason: 'unavailable', error: 'HTTP 200 with no readable Messages[0]' };
  }
  if (message.Status !== 'success') {
    const failure = errorDetail(message.Errors);
    const reason = failure.serverSide ? 'unavailable' : 'refused';
    const label = failure.recipient ? 'recipient refused' : 'provider refused';
    return {
      ok: false,
      reason,
      error: bounded(`${label}: HTTP 200 status ${String(message.Status)} ${failure.detail}`.trim()),
    };
  }
  return { ok: true, messageId: messageIdFrom(text, message) };
}

function failed(reason: MailFailureReason, error: string): MailResult {
  console.error(`mail: ${reason}: ${error}`);
  return { status: 'failed', reason, error };
}

/**
 * Send one registered message at most once per `(tenantId, template,
 * idempotencyKey)`. Resolves to a result in every case; never rejects.
 *
 * A failure that happens before anything is claimed (no credentials, a bad
 * address, an unknown template or vars) leaves no row and spends no key, so it
 * can be fixed and tried again under the same key. Once the provider has been
 * asked, the row stays and the key stays spent, whatever the answer was.
 */
export async function sendMail<T extends MailTemplate>(
  db: D1Database,
  env: MailEnv,
  input: SendMailInput<T>,
): Promise<MailResult> {
  try {
    const apiKey = env.MAILJET_API_KEY;
    const secretKey = env.MAILJET_SECRET_KEY;
    if (!apiKey || !secretKey) return failed('config', 'MAILJET_API_KEY or MAILJET_SECRET_KEY is not set');

    const definition = TEMPLATES[input.template] as TemplateDefinition<TemplateVars[T]> | undefined;
    if (definition === undefined) return failed('config', `unknown template "${String(input.template)}"`);
    if (!isMailAddress(input.to)) return failed('recipient', 'recipient is not a valid email address');
    if (typeof input.tenantId !== 'string' || input.tenantId === '') return failed('config', 'no tenant named');
    if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') {
      return failed('config', 'no idempotency key');
    }

    let rendered: RenderedMail;
    try {
      const given = Object.keys(input.vars as object).sort();
      const declared = [...definition.vars].sort();
      if (given.join() !== declared.join()) {
        throw new Error(`vars [${given.join(', ')}] do not match declared [${declared.join(', ')}]`);
      }
      rendered = definition.render(input.vars);
    } catch (error) {
      return failed(
        'config',
        `template "${input.template}": ${error instanceof Error ? error.message : 'render failed'}`,
      );
    }

    const log = new EmailLogRepository(db);
    let row: Awaited<ReturnType<EmailLogRepository['claim']>>;
    try {
      row = await log.claim({
        tenantId: input.tenantId,
        template: input.template,
        idempotencyKey: input.idempotencyKey,
        recipient: input.to,
        at: Date.now(),
      });
    } catch {
      // Without the mutex there is no safe send: a retry of this call could duplicate it.
      return failed('log', 'could not write the send log; nothing was sent');
    }
    if (row === null) return { status: 'duplicate' };

    const outcome = await post(
      { MAILJET_API_KEY: apiKey, MAILJET_SECRET_KEY: secretKey },
      {
        Messages: [
          {
            From: MAIL_FROM,
            To: [{ Email: input.to }],
            Subject: rendered.subject,
            TextPart: rendered.text,
            HTMLPart: rendered.html,
          },
        ],
      },
    );

    try {
      await log.settle(
        row.id,
        outcome.ok
          ? { status: 'sent', providerMessageId: outcome.messageId, at: Date.now() }
          : { status: 'failed', error: `${outcome.reason}: ${outcome.error}`, at: Date.now() },
      );
    } catch {
      console.error(`mail: could not settle email_log row ${row.id}; it stays pending`);
    }

    if (outcome.ok) return { status: 'sent', messageId: outcome.messageId };
    return failed(outcome.reason, outcome.error);
  } catch {
    // Anything unforeseen is still not the caller's error.
    return failed('unavailable', 'unexpected error in the mailer');
  }
}
