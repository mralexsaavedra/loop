-- Login (docs/lan-services.md -> Security): LOOP authenticates people itself. `app_user.password_hash` holds the
-- scrypt string password.js writes (`scrypt$N=..,r=..,p=..$<salt>$<hash>`, parameters inside so they can change
-- later); NULL = that user cannot sign in. Sessions are server-side rows: the browser holds a random 32-byte token,
-- the database only its SHA-256 (a leaked table or backup is no usable cookie). A session has a fixed lifetime
-- (`expires_at`, set at creation) and a `last_seen_at` the service refreshes while the session is in use.
-- Deleting a user deletes their sessions. Runs once (schema_migrations ledger), in one transaction.
ALTER TABLE app_user ADD COLUMN password_hash TEXT CHECK (password_hash IS NULL OR char_length(password_hash) BETWEEN 1 AND 512);

CREATE TABLE app_session (
  token_hash    BYTEA        PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  user_id       BIGINT       NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  created_at    TIMESTAMPTZ  NOT NULL,
  last_seen_at  TIMESTAMPTZ  NOT NULL,
  expires_at    TIMESTAMPTZ  NOT NULL CHECK (expires_at > created_at)
);
CREATE INDEX app_session_user_idx ON app_session (user_id);
CREATE INDEX app_session_expires_idx ON app_session (expires_at);
