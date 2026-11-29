-- Tenancy, part 6 (OPTIONAL `documents` group, after 012): one document per (user, kind); each user's `revision`
-- counts that user's saves. See 016 for the pattern.
ALTER TABLE app_document ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1 REFERENCES app_user (id);
ALTER TABLE app_document ALTER COLUMN user_id DROP DEFAULT;
ALTER TABLE app_document DROP CONSTRAINT app_document_pkey;
ALTER TABLE app_document ADD PRIMARY KEY (user_id, kind);
