-- Tenancy, part 3 (OPTIONAL `settings` group, after 007 + 013): the nutrition settings row is per user.
-- Dropping `id` also drops the primary key and the CHECK (id = 1). See 016 for the pattern.
ALTER TABLE app_settings ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE app_settings ALTER COLUMN user_id DROP DEFAULT;
ALTER TABLE app_settings DROP COLUMN id;
ALTER TABLE app_settings ADD PRIMARY KEY (user_id);
