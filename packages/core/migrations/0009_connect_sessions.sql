-- 0009_connect_sessions.sql
-- A durable copy of the dashboard's browser session and of the one-use sign-in state.
--
-- Both live primarily in Workers KV (`connect_session:<id>`, `connect_state:<id>`), which is fast but fails an
-- operation past its plan's daily limit and is eventually consistent. These tables are what the authorization Worker
-- falls back to when a KV read, write or delete fails, so a person already signed in stays signed in and a new
-- sign-in can still start. KV is tried first; these rows are the slower path (issue #79).
--
-- Neither table holds an identifier a browser can present: the key is the SHA-256 of the opaque id, so a copy of this
-- database does not hand out a live cookie. `connect_sessions` names an account and two times, nothing else.
-- `connect_states` holds where to land after sign-in and the hash of the browser nonce, never the nonce.
-- Times are Unix seconds, the same value the KV record carries. Expired rows are deleted when a new one is written
-- and when a lookup finds one; there is no job.
--
-- Not idempotent, like the rest: a second application must fail loudly.

CREATE TABLE connect_sessions (
  id_hash TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  signed_in_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX connect_sessions_expires_at ON connect_sessions (expires_at);

CREATE TABLE connect_states (
  id_hash TEXT PRIMARY KEY,
  return_to TEXT,
  nonce_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX connect_states_expires_at ON connect_states (expires_at);
