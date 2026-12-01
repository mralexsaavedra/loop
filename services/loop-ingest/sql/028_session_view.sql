-- The coach view (docs/lan-services.md -> Security -> Coach view): a session of an admin may be VIEWING another user,
-- read-only. The state lives on the session row, so it is per browser, ends with the session, and is read with it on
-- every request. It only counts while the viewed user still shares (app_user.share_with_coach) and the session's user
-- is still an admin (auth-db.js joins both): consent taken back, or a role removed, ends the view at the next request.
-- Deleting the viewed user clears it. Runs once (schema_migrations ledger), in one transaction.
ALTER TABLE app_session ADD COLUMN viewing_user_id BIGINT REFERENCES app_user (id) ON DELETE SET NULL;
