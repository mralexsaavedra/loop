-- Tenancy, part 7 (OPTIONAL `garmin` group, after 015): activities are keyed (user, Garmin id), the planned-workout
-- rows follow through a composite foreign key, the sync state is one row per user. See 016 for the pattern.
ALTER TABLE garmin_activity ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE garmin_activity ALTER COLUMN user_id DROP DEFAULT;
-- CASCADE: also drops garmin_activity_workout's foreign key on the old primary key (re-created below)
ALTER TABLE garmin_activity DROP CONSTRAINT garmin_activity_pkey CASCADE;
ALTER TABLE garmin_activity ADD PRIMARY KEY (user_id, id);
DROP INDEX garmin_activity_start_idx;
CREATE INDEX garmin_activity_start_idx ON garmin_activity (user_id, start_utc DESC);

ALTER TABLE garmin_activity_workout ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE garmin_activity_workout ALTER COLUMN user_id DROP DEFAULT;
ALTER TABLE garmin_activity_workout DROP CONSTRAINT garmin_activity_workout_pkey;
ALTER TABLE garmin_activity_workout ADD PRIMARY KEY (user_id, activity_id);
ALTER TABLE garmin_activity_workout ADD CONSTRAINT garmin_activity_workout_activity_fkey
  FOREIGN KEY (user_id, activity_id) REFERENCES garmin_activity (user_id, id) ON DELETE CASCADE;

ALTER TABLE garmin_sync_state ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE garmin_sync_state ALTER COLUMN user_id DROP DEFAULT;
ALTER TABLE garmin_sync_state DROP COLUMN id;
ALTER TABLE garmin_sync_state ADD PRIMARY KEY (user_id);
