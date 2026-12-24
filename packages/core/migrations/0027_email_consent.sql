-- 0027_email_consent.sql
-- The consent decision per address and message class, and the hashes of the removal links
-- non-transactional messages carry (issue #136).
--
-- A non-transactional message (the `marketing` class) does not answer an action the recipient took;
-- the address arrived with Google sign-in, and that is not consent to marketing. So the decision is
-- kept here per `(address, mail_class)`, with the instant it was made and the exact text shown when
-- it was made:
--
--   * `address` is the canonical address (trimmed, lower-cased) the decision belongs to, not a tenant:
--     leaving a list is per address, and the same person may later sign in again.
--   * `mail_class` is the closed vocabulary of non-transactional classes; `marketing` is the first.
--     A new class is a new migration, never an edit to a CHECK that has been applied.
--   * `decision` is `granted` (the person opted in, the exact wording shown stored in `shown_text`)
--     or `withdrawn` (they left the class from a removal link, or a future screen that withdraws it).
--   * `decided_at` is epoch milliseconds supplied by the caller; nothing in the code reads a clock.
--   * `shown_text` is the exact wording displayed when the decision was taken. An empty string is
--     refused by CHECK: a checkbox whose text was not stored is not a record.
--
-- `email_unsubscribe_tokens` holds only the SHA-256 of each removal token, with the address and class
-- it may end. A token is minted when a non-transactional message is sent and never stored; the route
-- hashes what it is given and looks the hash up here. The plaintext link is in the message only.
-- Rows here carry an address but no content and no token plaintext, and they are kept so a removal
-- link already sent keeps working until (and after) the decision is withdrawn.
--
-- Not idempotent, like the rest: a second application must fail loudly (table exists). Additive, so
-- it is applied to production by hand BEFORE the Worker that reads or writes these tables deploys.

CREATE TABLE email_consent (
  address TEXT NOT NULL,
  mail_class TEXT NOT NULL CHECK (mail_class IN ('marketing')),
  decision TEXT NOT NULL CHECK (decision IN ('granted', 'withdrawn')),
  decided_at INTEGER NOT NULL,
  shown_text TEXT NOT NULL CHECK (length(shown_text) > 0),
  PRIMARY KEY (address, mail_class)
);

CREATE TABLE email_unsubscribe_tokens (
  token_hash TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  mail_class TEXT NOT NULL CHECK (mail_class IN ('marketing')),
  created_at INTEGER NOT NULL
);
