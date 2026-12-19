/**
 * A Zotero API key at rest: AES-256-GCM under a versioned master secret, with
 * the tenant id bound as additional authenticated data.
 *
 * The AAD is the security property, not decoration. A ciphertext copied into
 * another tenant's row decrypts only if it was made for that tenant id, so a
 * database write that swaps keys between tenants fails at the tag instead of
 * handing one customer another customer's library. The key version is part of
 * the AAD too, and selects the secret: an unknown version is refused, never
 * guessed and never retried under a version that happens to be present.
 *
 * Pure by construction: no `env`, no I/O, no clock. The master keyring is an
 * argument, so a test or an operator tool supplies the secrets and this module
 * has no configuration access. The only randomness is the CSPRNG IV.
 *
 * Wire format: `ciphertext` and `iv` are standard base64. `ciphertext` is the
 * AES-GCM output including its 16-byte tag; `iv` is 12 bytes, freshly random for
 * every encryption. `keyVersion` is echoed so a caller stores one row of three
 * fields with nothing implicit.
 */

/** AES-256: only 32-byte secrets are accepted, so a short env value fails loudly. */
const SECRET_BYTES = 32;
/** 96-bit IV, the GCM size that needs no additional derivation. */
const IV_BYTES = 12;
/** GCM appends a 16-byte tag; a ciphertext that cannot hold one is malformed. */
const GCM_TAG_BYTES = 16;
/** Domain separation so this key use can never collide with another. */
const AAD_DOMAIN = 'zotero-mcp/credential/aes-gcm/v1';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Version -> raw 32-byte secret, or a string used as its UTF-8 bytes. */
export type MasterKeyring = Readonly<Record<number, string | Uint8Array>>;

export interface EncryptKeyInput {
  plaintext: string;
  /** The tenant the ciphertext belongs to. Bound into the AAD. */
  tenantId: string | number;
  /** Which keyring entry encrypts. Stored beside the ciphertext. */
  keyVersion: number;
  masterKeys: MasterKeyring;
}

export interface EncryptedKey {
  ciphertext: string;
  iv: string;
  keyVersion: number;
}

export interface DecryptKeyInput {
  ciphertext: string;
  iv: string;
  /** Must be the tenant the ciphertext was made for, or decryption is refused. */
  tenantId: string | number;
  keyVersion: number;
  masterKeys: MasterKeyring;
}

export type DecryptKeyResult = { ok: true; plaintext: string } | { ok: false; error: string };

/**
 * One refusal for every decryption failure — moved ciphertext, wrong IV, bad
 * tag, unknown version, malformed base64. A distinguishing message would be an
 * oracle; the caller only needs "this row does not open".
 */
export const DECRYPT_FAILURE = 'Stored key could not be decrypted.';

function refuse(): DecryptKeyResult {
  return { ok: false, error: DECRYPT_FAILURE };
}

function normalizeTenantId(tenantId: string | number): string {
  if (typeof tenantId === 'number') {
    if (!Number.isSafeInteger(tenantId)) {
      throw new Error('crypto: tenant id must be a non-empty string or a safe integer');
    }
    return String(tenantId);
  }
  if (tenantId.length === 0) {
    throw new Error('crypto: tenant id must be a non-empty string or a safe integer');
  }
  return tenantId;
}

/** Selects the secret by version; an absent version is an error, never a fallback. */
function masterSecret(masterKeys: MasterKeyring, keyVersion: number): Uint8Array {
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new Error(`crypto: master key version ${String(keyVersion)} is not configured`);
  }
  const raw = masterKeys[keyVersion];
  if (raw === undefined) {
    throw new Error(`crypto: master key version ${String(keyVersion)} is not configured`);
  }
  const secret = typeof raw === 'string' ? encoder.encode(raw) : raw;
  if (secret.byteLength !== SECRET_BYTES) {
    throw new Error(`crypto: master key version ${String(keyVersion)} must be ${SECRET_BYTES} bytes`);
  }
  return secret;
}

/**
 * JSON makes the AAD unambiguous for any tenant id: no newline or separator in
 * an id can make (tenant, version) collide with another pair.
 */
function aadFor(tenantId: string, keyVersion: number): Uint8Array {
  return encoder.encode(JSON.stringify([AAD_DOMAIN, tenantId, keyVersion]));
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Throws on malformed base64; `decryptKey` turns that into a refusal. */
function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * Encrypt a key for one tenant. A misconfigured keyring or tenant id throws:
 * that is a programming error on the write path, and the message names the
 * version or the rule, never the plaintext or a secret.
 */
export async function encryptKey(input: EncryptKeyInput): Promise<EncryptedKey> {
  const tenantId = normalizeTenantId(input.tenantId);
  const secret = masterSecret(input.masterKeys, input.keyVersion);

  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await crypto.subtle.importKey('raw', secret, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aadFor(tenantId, input.keyVersion) },
    key,
    encoder.encode(input.plaintext),
  );

  return {
    ciphertext: encodeBase64(new Uint8Array(ciphertext)),
    iv: encodeBase64(iv),
    keyVersion: input.keyVersion,
  };
}

/**
 * Decrypt a stored key, or refuse. Never throws: every failure — a ciphertext
 * from another tenant, a tampered byte, an unknown version, malformed input —
 * becomes the same `DECRYPT_FAILURE` result, and no message or log carries the
 * plaintext, the ciphertext or the master secret.
 */
export async function decryptKey(input: DecryptKeyInput): Promise<DecryptKeyResult> {
  try {
    const tenantId = normalizeTenantId(input.tenantId);
    const secret = masterSecret(input.masterKeys, input.keyVersion);

    const iv = decodeBase64(input.iv);
    if (iv.byteLength !== IV_BYTES) return refuse();

    const ciphertext = decodeBase64(input.ciphertext);
    // A Zotero key is never empty, so a body of zero bytes is malformed input.
    if (ciphertext.byteLength <= GCM_TAG_BYTES) return refuse();

    const key = await crypto.subtle.importKey('raw', secret, { name: 'AES-GCM' }, false, ['decrypt']);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aadFor(tenantId, input.keyVersion) },
      key,
      ciphertext,
    );

    const text = decoder.decode(plaintext);
    return text.length === 0 ? refuse() : { ok: true, plaintext: text };
  } catch {
    return refuse();
  }
}
