-- Roles and sharing consent (docs/lan-services.md -> Security -> Admin and coach view). `is_admin`: the user may manage
-- the other users from the page (the /admin routes) and view, read-only, the page of a user who shares.
-- `share_with_coach`: that user's consent to be viewed; only they change it from the page, and it is off for every new
-- user. The install's first user (id 1, sql/016) becomes the admin here, so an install always has one; nobody shares
-- until they (or the operator, with scripts/user.js) say so. Runs once (schema_migrations ledger), in one transaction.
ALTER TABLE app_user ADD COLUMN is_admin BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE app_user ADD COLUMN share_with_coach BOOLEAN NOT NULL DEFAULT false;
UPDATE app_user SET is_admin = true WHERE id = 1;
