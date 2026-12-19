import { describe, expect, it, vi } from 'vitest';
import {
  DECRYPT_FAILURE,
  type DecryptKeyInput,
  type DecryptKeyResult,
  decryptKey,
  encryptKey,
  type MasterKeyring,
} from '../src/crypto';

/**
 * Isolation case 18 (ciphertext moved between tenants) and attacks 5 and 6 of
 * `.work/multitenant/plans/m1-plan.md`: AES-GCM with the tenant id as additional
 * authenticated data, a random 96-bit IV per encryption, and a versioned master
 * secret. One test per brief case, named after the case number.
 *
 * Nothing here reads env or calls fetch: the master keyring is an argument.
 */

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const PLAINTEXT = 'ZOTERO_API_KEY_example_123456';

/** Recognisable bytes, so a leaked master key is detectable in a message. */
const MASTER_1 = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const MASTER_2 = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);

const keyring: MasterKeyring = { 1: MASTER_1, 2: MASTER_2 };

function decode(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function encode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function flip(bytes: Uint8Array, index: number): Uint8Array {
  const copy = bytes.slice();
  copy[index] = (copy[index] ?? 0) ^ 0xff;
  return copy;
}

async function sample(tenantId = TENANT_A, keyVersion = 1, masterKeys = keyring) {
  return encryptKey({ plaintext: PLAINTEXT, tenantId, keyVersion, masterKeys });
}

/** Decrypt must answer, never throw: a throw here is the failure under test. */
async function attempt(input: DecryptKeyInput): Promise<DecryptKeyResult> {
  try {
    return await decryptKey(input);
  } catch (error) {
    throw new Error(`decryptKey threw: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function expectRefusal(result: DecryptKeyResult): string {
  if (result.ok) throw new Error(`expected a refusal, got the plaintext back: ${result.plaintext}`);
  expect(result.error).toBe(DECRYPT_FAILURE);
  expect(result.error).not.toContain(PLAINTEXT);
  return result.error;
}

describe('crypto: encrypted Zotero key', () => {
  it('case 1: a round trip returns the original plaintext', async () => {
    const encrypted = await sample();
    const result = await attempt({ ...encrypted, tenantId: TENANT_A, masterKeys: keyring });
    expect(result).toEqual({ ok: true, plaintext: PLAINTEXT });
  });

  it('case 2: ciphertext moved to another tenant id fails to decrypt (AAD binding)', async () => {
    const encrypted = await sample(TENANT_A);
    const moved = await attempt({ ...encrypted, tenantId: TENANT_B, masterKeys: keyring });
    expectRefusal(moved);

    // The same ciphertext still opens for its own tenant, so the refusal is the
    // binding and not a broken fixture.
    const own = await attempt({ ...encrypted, tenantId: TENANT_A, masterKeys: keyring });
    expect(own).toEqual({ ok: true, plaintext: PLAINTEXT });
  });

  it('case 3: a tampered ciphertext byte fails the authentication tag', async () => {
    const encrypted = await sample();
    const bytes = decode(encrypted.ciphertext);

    const body = { ...encrypted, ciphertext: encode(flip(bytes, 0)), tenantId: TENANT_A, masterKeys: keyring };
    expectRefusal(await attempt(body));

    const tag = {
      ...encrypted,
      ciphertext: encode(flip(bytes, bytes.length - 1)),
      tenantId: TENANT_A,
      masterKeys: keyring,
    };
    expectRefusal(await attempt(tag));
  });

  it('case 4: a tampered IV fails', async () => {
    const encrypted = await sample();
    const iv = encode(flip(decode(encrypted.iv), 0));
    expectRefusal(await attempt({ ...encrypted, iv, tenantId: TENANT_A, masterKeys: keyring }));
  });

  it('case 5: encrypting the same plaintext twice yields different ciphertext', async () => {
    const first = await sample();
    const second = await sample();
    expect(first.ciphertext).not.toBe(second.ciphertext);

    expect(await attempt({ ...first, tenantId: TENANT_A, masterKeys: keyring })).toEqual({
      ok: true,
      plaintext: PLAINTEXT,
    });
    expect(await attempt({ ...second, tenantId: TENANT_A, masterKeys: keyring })).toEqual({
      ok: true,
      plaintext: PLAINTEXT,
    });
  });

  it('case 6: the IV is 12 bytes and differs between encryptions', async () => {
    const seen = new Set<string>();
    for (let index = 0; index < 16; index++) {
      const encrypted = await sample();
      expect(decode(encrypted.iv).length).toBe(12);
      expect(encrypted.keyVersion).toBe(1);
      seen.add(encrypted.iv);
    }
    expect(seen.size).toBe(16);
  });

  it('case 7: an unknown keyVersion is refused and never falls back to another version', async () => {
    const first = await sample(TENANT_A, 1);
    const second = await sample(TENANT_A, 2);

    // Both versions exist in the keyring. A row whose version was changed must
    // not open under the other key, and must not be retried under the other key.
    expectRefusal(await attempt({ ...first, keyVersion: 2, tenantId: TENANT_A, masterKeys: keyring }));
    expectRefusal(await attempt({ ...second, keyVersion: 1, tenantId: TENANT_A, masterKeys: keyring }));

    // Each opens only under the version it was made with.
    expect(await attempt({ ...first, tenantId: TENANT_A, masterKeys: keyring })).toEqual({
      ok: true,
      plaintext: PLAINTEXT,
    });
    expect(await attempt({ ...second, tenantId: TENANT_A, masterKeys: keyring })).toEqual({
      ok: true,
      plaintext: PLAINTEXT,
    });

    // A version absent from the keyring is a refusal, not a guess.
    expectRefusal(await attempt({ ...first, keyVersion: 3, tenantId: TENANT_A, masterKeys: keyring }));
    expectRefusal(await attempt({ ...first, keyVersion: 0, tenantId: TENANT_A, masterKeys: keyring }));
    expectRefusal(await attempt({ ...first, keyVersion: 1.5, tenantId: TENANT_A, masterKeys: keyring }));

    await expect(
      encryptKey({ plaintext: PLAINTEXT, tenantId: TENANT_A, keyVersion: 3, masterKeys: keyring }),
    ).rejects.toThrow();
  });

  it('case 8: truncated, empty or malformed input is refused instead of throwing', async () => {
    const encrypted = await sample();
    const bytes = decode(encrypted.ciphertext);

    const refusals: DecryptKeyInput[] = [
      { ...encrypted, ciphertext: '', tenantId: TENANT_A, masterKeys: keyring },
      { ...encrypted, ciphertext: encode(new Uint8Array(0)), tenantId: TENANT_A, masterKeys: keyring },
      { ...encrypted, ciphertext: encode(bytes.slice(0, 1)), tenantId: TENANT_A, masterKeys: keyring },
      { ...encrypted, ciphertext: encode(bytes.slice(0, 16)), tenantId: TENANT_A, masterKeys: keyring },
      { ...encrypted, ciphertext: encode(bytes.slice(0, -1)), tenantId: TENANT_A, masterKeys: keyring },
      { ...encrypted, iv: '', tenantId: TENANT_A, masterKeys: keyring },
      { ...encrypted, iv: encode(decode(encrypted.iv).slice(0, 11)), tenantId: TENANT_A, masterKeys: keyring },
      { ...encrypted, iv: encode(new Uint8Array(13)), tenantId: TENANT_A, masterKeys: keyring },
      { ...encrypted, ciphertext: 'not base64 !!!', tenantId: TENANT_A, masterKeys: keyring },
      { ...encrypted, tenantId: '', masterKeys: keyring },
    ];

    for (const input of refusals) expectRefusal(await attempt(input));
  });

  it('case 9: no refusal, thrown error or console call contains a secret', async () => {
    const spies = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'error'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'debug'),
    ];

    const encrypted = await sample();
    const messages: string[] = [];
    messages.push(expectRefusal(await attempt({ ...encrypted, tenantId: TENANT_B, masterKeys: keyring })));
    messages.push(
      expectRefusal(
        await attempt({
          ...encrypted,
          ciphertext: encode(flip(decode(encrypted.ciphertext), 0)),
          tenantId: TENANT_A,
          masterKeys: keyring,
        }),
      ),
    );

    for (const input of [
      { plaintext: PLAINTEXT, tenantId: TENANT_A, keyVersion: 9, masterKeys: keyring },
      { plaintext: PLAINTEXT, tenantId: '', keyVersion: 1, masterKeys: keyring },
    ]) {
      try {
        await encryptKey(input);
        throw new Error('expected encryptKey to refuse this configuration');
      } catch (error) {
        messages.push(error instanceof Error ? error.message : String(error));
      }
    }

    const secrets = [
      PLAINTEXT,
      encrypted.ciphertext,
      encrypted.iv,
      [...MASTER_1].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
      encode(MASTER_1),
    ];
    for (const message of messages) {
      for (const secret of secrets) expect(message).not.toContain(secret);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
