-- 0011_file_links.sql
-- Short-lived download links for the PDF copies in R2 (issue #90).
--
-- `zotero_download_pdf` stores a copy under the tenant's namespace and hands the client a URL that serves it, for a
-- client that will not pass an embedded file to the model. The URL carries an opaque random token and nothing else; this
-- table maps its SHA-256 to the one object it may read. The token is never stored, so a copy of the database holds no
-- working link. A link lasts ten minutes and names one tenant's one object: it is a bearer, so anyone holding the URL
-- can read that file until it expires, and nothing else.
--
-- Expired rows are deleted when a new link is made and when disconnect deletes the tenant's copies; there is no job.
-- `tenant_id` has no foreign key: the single-tenant deployment has no tenant row and makes no links, and a link must
-- never keep a tenant row alive.
--
-- **The one migration that is idempotent, and the reason is history, not taste.** It was applied to the remote
-- database under the name `0011_file_links.sql`, beside `0011_donation_invoices.sql` from a concurrent branch, and two
-- files cannot share a prefix forever (issue #97). Renaming it makes the tool treat it as pending and replay it, so the
-- guards below let that replay land on nothing instead of failing the migrate step. A fresh instance still gets the
-- table exactly once, and nothing else in this directory may take the `IF NOT EXISTS` shortcut: for every other file a
-- second application must fail loudly.

CREATE TABLE IF NOT EXISTS file_links (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS file_links_by_tenant ON file_links (tenant_id);
CREATE INDEX IF NOT EXISTS file_links_expires_at ON file_links (expires_at);
