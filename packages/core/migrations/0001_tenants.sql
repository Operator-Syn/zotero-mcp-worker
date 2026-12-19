-- 0001_tenants.sql
-- Accounts (who signed in), tenants (one Zotero library connection), the
-- encrypted Zotero credential and the daily usage counter.
--
-- Statements are deliberately not idempotent (no IF NOT EXISTS): applying this
-- file twice must fail loudly. Production applies it through
-- `wrangler d1 migrations apply`, which records applied files in d1_migrations.
--
-- Nothing here stores a plaintext key. zotero_credentials holds exactly the
-- three fields encryptKey() returns (ciphertext, iv, key_version) and the
-- tenant id the ciphertext is bound to as AES-GCM additional authenticated
-- data, plus non-key metadata (owner id, validation and revocation stamps).

CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  auth_issuer TEXT NOT NULL,
  auth_subject TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (auth_issuer, auth_subject)
);

CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'read_only', 'suspended')),
  writes_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (writes_opt_in IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE INDEX tenants_by_account ON tenants (account_id);

CREATE TABLE zotero_credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants (id) ON DELETE CASCADE,
  zotero_user_id TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  last_validated_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE usage_daily (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  weight INTEGER NOT NULL DEFAULT 0 CHECK (weight >= 0),
  PRIMARY KEY (tenant_id, day)
);
