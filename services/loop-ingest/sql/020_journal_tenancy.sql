-- Tenancy, part 5 (OPTIONAL `journal` group, after 010): a journal day is keyed (user, date) and the
-- switched-off behaviours are one row per user. See 016 for the pattern.
ALTER TABLE journal_day ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE journal_day ALTER COLUMN user_id DROP DEFAULT;
ALTER TABLE journal_day DROP CONSTRAINT journal_day_pkey;
ALTER TABLE journal_day ADD PRIMARY KEY (user_id, date);

ALTER TABLE journal_settings ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE journal_settings ALTER COLUMN user_id DROP DEFAULT;
ALTER TABLE journal_settings DROP COLUMN id;
ALTER TABLE journal_settings ADD PRIMARY KEY (user_id);
