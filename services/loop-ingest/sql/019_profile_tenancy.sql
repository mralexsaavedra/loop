-- Tenancy, part 4 (OPTIONAL `profile` group, after 011): the onboarding row is per user. See 016 for the pattern.
ALTER TABLE app_profile ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE app_profile ALTER COLUMN user_id DROP DEFAULT;
ALTER TABLE app_profile DROP COLUMN id;
ALTER TABLE app_profile ADD PRIMARY KEY (user_id);
