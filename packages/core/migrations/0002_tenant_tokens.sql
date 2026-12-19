-- 0002_tenant_tokens.sql
-- Interim request principals, until the OAuth resource server (M2) maps a JWT
-- subject to an account.
--
-- A tenant's agent presents an opaque bearer token. Only its SHA-256 is stored,
-- so a database read cannot mint a working credential, and lookup is by that
-- hash rather than by a plaintext column. Revocation of a token is deleting its
-- row; the credential it grants access to is revoked separately, in
-- zotero_credentials, so losing one does not imply the other.
--
-- Not idempotent, like 0001: a second application must fail loudly.

CREATE TABLE tenant_tokens (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

CREATE INDEX tenant_tokens_by_tenant ON tenant_tokens (tenant_id);
