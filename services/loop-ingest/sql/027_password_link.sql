-- One-time links to set a password (docs/lan-services.md -> Security -> Password links): an admin issues one for a user
-- from the page and hands it over; the person opens it and chooses their own password, so the admin never knows it. The
-- link carries 32 random bytes; the database holds only their SHA-256 (a leaked table or backup is no usable link). At
-- most ONE link per user (a new one replaces the old one), it ends at `expires_at`, and using it deletes it in the same
-- statement that sets the password. Deleting a user deletes their link. Runs once (schema_migrations ledger).
CREATE TABLE password_link (
  user_id     BIGINT       PRIMARY KEY REFERENCES app_user (id) ON DELETE CASCADE,
  token_hash  BYTEA        NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_at  TIMESTAMPTZ  NOT NULL,
  expires_at  TIMESTAMPTZ  NOT NULL CHECK (expires_at > created_at)
);
