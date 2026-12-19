#!/usr/bin/env bun
/**
 * Hand-provision one pilot tenant from a customer's own Zotero Web API key.
 *
 *   bun apps/mcp/scripts/provision-tenant.mjs \
 *     --tenant-id tenant-a \
 *     --key-file /dev/stdin \
 *     --token-file tenant-a.token
 *
 * Run by a human, once per customer, during the pilot. It validates the key
 * against `GET https://api.zotero.org/keys/current` using that customer key
 * only, encrypts it under `ZOTERO_KEYRING` with `@zmcp/core`'s `encryptKey` and
 * the tenant id as additional authenticated data, and prints the four INSERT
 * statements to stdout. It never talks to D1, locally or remotely: the operator
 * applies the statements with `wrangler d1 execute`.
 *
 * Secrecy is the contract. No output — stdout, stderr, any exit path — contains
 * the plaintext Zotero key, the bearer token, the keyring or the master secret.
 * A refused key reports the HTTP status, never the response body, because that
 * body can name a library id and confirm an account exists. The bearer token is
 * taken from a file the operator already holds and only its SHA-256 is emitted,
 * so the script never prints a working credential; generating one and printing
 * it once would put it in a terminal scrollback and a transcript.
 *
 * The whole path is exercisable offline with `--keys-current-json`, and
 * `--dry-run` validates without emitting rows. `--help` works with no
 * environment at all.
 *
 * Exit codes: 0 success or --help, 2 refused, 1 unexpected failure.
 */

import { decryptKey, encryptKey } from '@zmcp/core';

const KEYS_CURRENT_URL = 'https://api.zotero.org/keys/current';
const TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ZOTERO_KEY_PATTERN = /^[A-Za-z0-9]{8,128}$/;
const TOKEN_MIN_LENGTH = 32;
const TOKEN_MAX_LENGTH = 512;

export const USAGE = `Usage: bun apps/mcp/scripts/provision-tenant.mjs --tenant-id <id> --key-file <path> --token-file <path> [options]

Turn a customer's Zotero Web API key into the rows for one hand-provisioned
pilot tenant. The key is validated with GET /keys/current, encrypted under
ZOTERO_KEYRING with the tenant id bound as additional authenticated data, and
printed as SQL. Nothing is written to D1: apply the output yourself with
\`wrangler d1 execute\`.

Required:
  --tenant-id <id>       1-64 chars of [A-Za-z0-9_-], starting alphanumeric
  --key-file <path>      file holding the customer's Zotero Web API key
  --token-file <path>    file holding the tenant bearer token its agent will
                         present, at least ${TOKEN_MIN_LENGTH} chars. Only its SHA-256 is
                         emitted; the value is never printed.

Options:
  --key-version <n>      keyring version to encrypt under (default: the only
                         version present in ZOTERO_KEYRING)
  --account-issuer <s>   accounts.auth_issuer (default: pilot)
  --account-subject <s>  accounts.auth_subject (default: the tenant id)
  --writes-opt-in        set tenants.writes_opt_in = 1 (default: 0, read-only)
  --keys-current-json <path>
                         read the /keys/current answer from a fixture instead of
                         the network. The file is either the success body or an
                         object {"status": <n>, "body": <ignored>} for a refusal.
  --dry-run              validate everything, print a summary, mint no rows
  -h, --help             show this help and exit

Environment:
  ZOTERO_KEYRING         required for a real run: a JSON object mapping key
                         version to a base64-encoded 32-byte AES-256 secret, the
                         same secret the deployment holds.

Exit codes: 0 success or --help, 2 refused, 1 unexpected failure.

Nothing this script prints contains the Zotero key, the keyring, the master
secret or the bearer token. Failures report a status or a configuration rule,
never a response body or an id taken from one.`;

/** Every expected refusal is one of these: one line, no stack trace. */
class Refusal extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'Refusal';
  }
}

/**
 * @typedef {object} ProvisionOptions
 * @property {string[]} [argv]
 * @property {Record<string, string | undefined>} [env]
 * @property {(path: string) => Promise<string>} [readTextFile]
 * @property {(input: string, init?: object) => Promise<Response>} [fetchImpl]
 * @property {() => string} [now]
 */

/**
 * @typedef {object} ProvisionResult
 * @property {number} exitCode
 * @property {string} stdout
 * @property {string} stderr
 */

/** Bun-only, and referenced lazily so the module also loads inside workerd. */
async function defaultReadTextFile(path) {
  if (typeof Bun === 'undefined') throw new Error('file reads need the bun runtime');
  return Bun.file(path).text();
}

/**
 * `ZOTERO_KEYRING` is a JSON object mapping key version to a base64-encoded
 * 32-byte AES-256 secret, exactly as the deployment declares it. A message here
 * names a version or a rule, never a secret.
 *
 * @param {string | undefined} value
 * @returns {{keyring: Record<number, Uint8Array>, versions: number[]}}
 */
function parseKeyring(value) {
  const raw = String(value ?? '').trim();
  if (raw === '') throw new Refusal('ZOTERO_KEYRING is not set (expected a JSON object of version -> base64 secret)');

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Refusal('ZOTERO_KEYRING is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Refusal('ZOTERO_KEYRING must be a JSON object of version -> base64 secret');
  }

  /** @type {Record<number, Uint8Array>} */
  const keyring = {};
  for (const [version, secret] of Object.entries(parsed)) {
    if (!/^[1-9]\d*$/.test(version)) throw new Refusal(`ZOTERO_KEYRING has an invalid version "${version}"`);
    if (typeof secret !== 'string') throw new Refusal(`ZOTERO_KEYRING version ${version} is not a string`);
    let bytes;
    try {
      const binary = atob(secret);
      bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    } catch {
      throw new Refusal(`ZOTERO_KEYRING version ${version} is not base64`);
    }
    if (bytes.byteLength !== 32) throw new Refusal(`ZOTERO_KEYRING version ${version} must decode to 32 bytes`);
    keyring[Number(version)] = bytes;
  }

  const versions = Object.keys(keyring)
    .map(Number)
    .sort((left, right) => left - right);
  if (versions.length === 0) throw new Refusal('ZOTERO_KEYRING is empty');
  return { keyring, versions };
}

/**
 * Picks the encryption version. One keyring entry needs no flag; several mean
 * the operator must say which one, because guessing would file the credential
 * under a version the next rotation does not expect.
 *
 * @param {number[]} versions
 * @param {string | undefined} requested
 * @returns {number}
 */
function selectKeyVersion(versions, requested) {
  if (requested === undefined) {
    if (versions.length !== 1) {
      throw new Refusal(
        `ZOTERO_KEYRING has versions ${versions.join(', ')}; pass --key-version to choose the one to encrypt under`,
      );
    }
    return versions[0];
  }
  if (!/^[1-9]\d*$/.test(requested)) throw new Refusal('--key-version must be a positive integer');
  const version = Number(requested);
  if (!versions.includes(version)) {
    throw new Refusal(`ZOTERO_KEYRING has no version ${version} (it has ${versions.join(', ')})`);
  }
  return version;
}

/**
 * @param {string[]} argv
 * @returns {{help: boolean, dryRun: boolean, writesOptIn: boolean, tenantId?: string,
 *   keyFile?: string, tokenFile?: string, keyVersion?: string, accountIssuer?: string,
 *   accountSubject?: string, keysCurrentJson?: string}}
 */
function parseArgs(argv) {
  const options = { help: false, dryRun: false, writesOptIn: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Refusal(`${arg} needs a value`);
      index += 1;
      return next;
    };
    switch (arg) {
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--writes-opt-in':
        options.writesOptIn = true;
        break;
      case '--tenant-id':
        options.tenantId = value();
        break;
      case '--key-file':
        options.keyFile = value();
        break;
      case '--token-file':
        options.tokenFile = value();
        break;
      case '--key-version':
        options.keyVersion = value();
        break;
      case '--account-issuer':
        options.accountIssuer = value();
        break;
      case '--account-subject':
        options.accountSubject = value();
        break;
      case '--keys-current-json':
        options.keysCurrentJson = value();
        break;
      default:
        throw new Refusal(`unknown option ${arg} (run with --help)`);
    }
  }
  return options;
}

/** @param {string} value @param {string} flag @returns {string} */
function required(value, flag) {
  if (value === undefined || value.trim() === '') throw new Refusal(`${flag} is required`);
  return value;
}

/**
 * The accounts row's natural key must survive a one-line SQL literal unchanged.
 * @param {string} value @param {string} flag @returns {string}
 */
function sqlIdentity(value, flag) {
  if (value.trim() === '') throw new Refusal(`${flag} must not be empty`);
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) throw new Refusal(`${flag} must not contain control characters`);
  }
  if (value.length > 200) throw new Refusal(`${flag} is too long`);
  return value;
}

/** SQLite string literal: double every quote, nothing else is special. */
function sqlText(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/** @param {string} value */
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** @param {string} path @returns {Promise<unknown>} */
async function readJson(readTextFile, path) {
  const text = await readTextFile(path);
  try {
    return JSON.parse(text);
  } catch {
    throw new Refusal(`${path} is not valid JSON`);
  }
}

/**
 * GET /keys/current with the customer's key, or the fixture standing in for it.
 * A non-200 status is reported as the status alone: the body is never read,
 * logged or forwarded.
 *
 * @param {object} input
 * @param {string} input.key
 * @param {(path: string) => Promise<string>} input.readTextFile
 * @param {(input: string, init?: object) => Promise<Response>} input.fetchImpl
 * @param {string | undefined} input.fixturePath
 * @returns {Promise<{userID: string}>}
 */
async function validateKey({ key, readTextFile, fetchImpl, fixturePath }) {
  let status = 200;
  let body;

  if (fixturePath !== undefined) {
    const fixture = await readJson(readTextFile, fixturePath);
    if (typeof fixture === 'object' && fixture !== null && !Array.isArray(fixture) && 'status' in fixture) {
      status = Number(fixture.status);
      body = undefined;
    } else {
      body = fixture;
    }
  } else {
    let response;
    try {
      response = await fetchImpl(KEYS_CURRENT_URL, {
        method: 'GET',
        headers: { 'Zotero-API-Key': key, Accept: 'application/json' },
      });
    } catch {
      throw new Refusal('could not reach Zotero to validate the key (network error)');
    }
    status = response.status;
    if (status === 200) {
      try {
        body = await response.json();
      } catch {
        throw new Refusal('Zotero returned a /keys/current response that is not JSON');
      }
    }
  }

  if (status === 401 || status === 403) {
    throw new Refusal(`Zotero rejected the key (HTTP ${status}); nothing was minted`);
  }
  if (status !== 200) throw new Refusal(`Zotero answered HTTP ${status} for /keys/current; nothing was minted`);

  const userID =
    typeof body === 'object' && body !== null ? /** @type {{userID?: unknown}} */ (body).userID : undefined;
  const asText = typeof userID === 'number' || typeof userID === 'string' ? String(userID) : '';
  if (!/^[1-9]\d{0,15}$/.test(asText)) {
    throw new Refusal('/keys/current did not report a usable userID; nothing was minted');
  }
  return { userID: asText };
}

/**
 * @param {object} input
 * @param {string} input.tenantId
 * @param {string} input.zoteroKey
 * @param {number} input.keyVersion
 * @param {Record<number, Uint8Array>} input.keyring
 * @returns {Promise<{ciphertext: string, iv: string, keyVersion: number}>}
 */
async function encryptAndVerify({ tenantId, zoteroKey, keyVersion, keyring }) {
  let encrypted;
  try {
    encrypted = await encryptKey({ plaintext: zoteroKey, tenantId, keyVersion, masterKeys: keyring });
  } catch (error) {
    // crypto.ts names the version or the rule and never the plaintext or secret.
    throw new Refusal(`could not encrypt the key: ${error instanceof Error ? error.message : 'unknown error'}`);
  }

  const opened = await decryptKey({
    ciphertext: encrypted.ciphertext,
    iv: encrypted.iv,
    tenantId,
    keyVersion,
    masterKeys: keyring,
  });
  if (!opened.ok || opened.plaintext !== zoteroKey) {
    throw new Refusal('the keyring could not decrypt the key it just encrypted; check ZOTERO_KEYRING');
  }
  return encrypted;
}

/**
 * The four INSERT statements, ordered accounts -> tenants -> credential ->
 * token so the file applies as-is. The tenant's account id is looked up by the
 * accounts row's unique natural key, so the operator never has to know an
 * AUTOINCREMENT value the database has not assigned yet.
 */
function renderStatements({
  tenantId,
  accountIssuer,
  accountSubject,
  zoteroUserId,
  encrypted,
  tokenHash,
  writesOptIn,
  createdAt,
}) {
  return `-- provision-tenant: hand-provisioned pilot tenant
-- tenant: ${tenantId}
-- account: auth_issuer=${accountIssuer} auth_subject=${accountSubject}
-- generated: ${createdAt}
-- writes_opt_in: ${writesOptIn ? '1 (opted in)' : '0 (read-only)'}
--
-- Apply with:
--   wrangler d1 execute zotero-mcp-tenants --remote --file <this file>
--
-- The bearer token's plaintext is not in this file and was not printed; share
-- it with the customer through the channel the token file came from.

INSERT INTO accounts (auth_issuer, auth_subject, created_at)
VALUES (${sqlText(accountIssuer)}, ${sqlText(accountSubject)}, ${sqlText(createdAt)})
ON CONFLICT (auth_issuer, auth_subject) DO NOTHING;

INSERT INTO tenants (id, account_id, status, writes_opt_in, created_at)
VALUES (
  ${sqlText(tenantId)},
  (SELECT id FROM accounts WHERE auth_issuer = ${sqlText(accountIssuer)} AND auth_subject = ${sqlText(accountSubject)}),
  'active',
  ${writesOptIn ? 1 : 0},
  ${sqlText(createdAt)}
);

INSERT INTO zotero_credentials (
  tenant_id, zotero_user_id, ciphertext, iv, key_version, last_validated_at, created_at
)
VALUES (
  ${sqlText(tenantId)},
  ${sqlText(zoteroUserId)},
  ${sqlText(encrypted.ciphertext)},
  ${sqlText(encrypted.iv)},
  ${encrypted.keyVersion},
  ${sqlText(createdAt)},
  ${sqlText(createdAt)}
);

INSERT INTO tenant_tokens (token_hash, tenant_id, created_at)
VALUES (${sqlText(tokenHash)}, ${sqlText(tenantId)}, ${sqlText(createdAt)});
`;
}

/**
 * Validate, encrypt and render. Pure with respect to I/O: every read and every
 * network call arrives through an argument, and output is returned as strings
 * so a test can assert on exactly what an operator would see.
 *
 * @param {ProvisionOptions} [options]
 * @returns {Promise<ProvisionResult>}
 */
export async function runProvision(options = {}) {
  const argv = options.argv ?? [];
  const env = options.env ?? {};
  const readTextFile = options.readTextFile ?? defaultReadTextFile;
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => new Date().toISOString());

  try {
    const parsed = parseArgs(argv);
    if (parsed.help) return { exitCode: 0, stdout: `${USAGE}\n`, stderr: '' };

    const tenantId = required(parsed.tenantId, '--tenant-id');
    if (!TENANT_ID_PATTERN.test(tenantId)) {
      throw new Refusal('--tenant-id must be 1-64 characters of [A-Za-z0-9_-] and start with a letter or digit');
    }
    const keyFile = required(parsed.keyFile, '--key-file');
    const accountIssuer = sqlIdentity(parsed.accountIssuer ?? 'pilot', '--account-issuer');
    const accountSubject = sqlIdentity(parsed.accountSubject ?? tenantId, '--account-subject');

    const { keyring, versions } = parseKeyring(env.ZOTERO_KEYRING);
    const keyVersion = selectKeyVersion(versions, parsed.keyVersion);

    let keyText;
    try {
      keyText = await readTextFile(keyFile);
    } catch {
      throw new Refusal(`--key-file ${keyFile} is not readable`);
    }
    const zoteroKey = keyText.trim();
    if (!ZOTERO_KEY_PATTERN.test(zoteroKey)) {
      throw new Refusal('the key file does not contain one Zotero Web API key');
    }

    const { userID } = await validateKey({
      key: zoteroKey,
      readTextFile,
      fetchImpl,
      fixturePath: parsed.keysCurrentJson,
    });

    const encrypted = await encryptAndVerify({ tenantId, zoteroKey, keyVersion, keyring });

    if (parsed.dryRun) {
      return {
        exitCode: 0,
        stdout: [
          'dry run: nothing was minted',
          `tenant: ${tenantId}`,
          `account: auth_issuer=${accountIssuer} auth_subject=${accountSubject}`,
          `zotero user: ${userID}`,
          `writes_opt_in: ${parsed.writesOptIn ? 1 : 0}`,
          `key version: ${keyVersion}`,
          `ciphertext: ${encrypted.ciphertext.length} base64 characters (not printed)`,
          'token: not hashed in a dry run',
          '',
        ].join('\n'),
        stderr: '',
      };
    }

    const tokenFile = required(parsed.tokenFile, '--token-file');
    let tokenText;
    try {
      tokenText = await readTextFile(tokenFile);
    } catch {
      throw new Refusal(`--token-file ${tokenFile} is not readable`);
    }
    const token = tokenText.trim();
    if (token.length < TOKEN_MIN_LENGTH || token.length > TOKEN_MAX_LENGTH) {
      throw new Refusal(
        `the token file must hold ${TOKEN_MIN_LENGTH}-${TOKEN_MAX_LENGTH} characters (openssl rand -hex 32 makes 64)`,
      );
    }
    const tokenHash = await sha256Hex(token);

    return {
      exitCode: 0,
      stdout: renderStatements({
        tenantId,
        accountIssuer,
        accountSubject,
        zoteroUserId: userID,
        encrypted,
        tokenHash,
        writesOptIn: parsed.writesOptIn,
        createdAt: now(),
      }),
      stderr: '',
    };
  } catch (error) {
    if (error instanceof Refusal) {
      return { exitCode: 2, stdout: '', stderr: `provision-tenant: ${error.message}\n` };
    }
    // A stack trace can carry an argument or an environment value; it does not
    // get to leave the process.
    return { exitCode: 1, stdout: '', stderr: 'provision-tenant: unexpected failure; nothing was minted.\n' };
  }
}

if (typeof Bun !== 'undefined' && import.meta.main) {
  const result = await runProvision({ argv: process.argv.slice(2), env: process.env });
  if (result.stdout !== '') process.stdout.write(result.stdout);
  if (result.stderr !== '') process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
