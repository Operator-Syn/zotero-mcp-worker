# The master keyring: base64 in the secret, raw bytes in the call

The deployment holds one secret, `ZOTERO_KEYRING`, as a JSON object mapping a key version to a **base64-encoded 32-byte** AES-256 secret:

```json
{ "1": "<base64 of 32 bytes>" }
```

Set it with `wrangler secret put ZOTERO_KEYRING`. The version is stored beside every ciphertext in `zotero_credentials.key_version`, and `decryptKey` selects the secret by that stored version — an unknown version is refused, never substituted.

## What `@zmcp/core` actually takes

`encryptKey` and `decryptKey` never read the environment. They take `masterKeys: MasterKeyring`, which is `Readonly<Record<number, string | Uint8Array>>`, and `crypto.ts`'s `masterSecret` selects one entry and requires exactly 32 bytes.

A `string` entry is used as its own **UTF-8 bytes**; it is not base64-decoded. The decoding layer is the caller's job:

```ts
const bytes = Uint8Array.from(atob(secret), (c) => c.charCodeAt(0));
await encryptKey({ plaintext: zoteroKey, tenantId, keyVersion: 1, masterKeys: { 1: bytes } });
```

Both in-tree callers decode exactly this way: `parseKeyring` in `apps/mcp/src/principal.ts`, and `parseKeyring` in `apps/mcp/scripts/provision-tenant.mjs`. A script that hands the base64 text straight to `masterKeys` will usually be refused — the text is 44 bytes, not 32 — but the check is on length, not provenance, so a 32-character base64 string is accepted as text and silently selects a secret nobody stored. `atob` first, always.

## Why the version is in the AAD

Encrypt and decrypt bind the tenant id **and** the key version into AES-GCM additional authenticated data. A ciphertext moved to another tenant's row, or decrypted with a different version than it was written with, fails at the tag and returns the single `DECRYPT_FAILURE` result. A rotation therefore adds a new version to the keyring and encrypts new writes under it; existing rows keep decrypting under the version they store. Error messages from this module name a version or a rule, never the plaintext, the ciphertext or a master secret.

The schema that stores these rows is described in [01-schema-and-migrations.md](01-schema-and-migrations.md).
