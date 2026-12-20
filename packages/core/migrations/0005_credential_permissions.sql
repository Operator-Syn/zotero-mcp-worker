-- 0005_credential_permissions.sql
-- What Zotero's `/keys/current` said the stored key may do, recorded beside it.
--
-- The key itself is only ever ciphertext. This column holds the non-secret
-- `access` object already returned by Zotero at intake (user grants and each
-- group grant), so the Connect state route can repeat the write-scope warning
-- on a reload without asking Zotero again.
--
-- Nullable because rows written before this migration have no recorded
-- permissions; the Connect route falls back to a fresh validation only for
-- those rows.
--
-- Not idempotent, like the rest: a second application must fail loudly.

ALTER TABLE zotero_credentials ADD COLUMN permissions TEXT;
