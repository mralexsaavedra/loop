-- Providers per user (docs/lan-services.md -> Strava and Garmin per user): one row per (user, provider) holds the credentials
-- the server syncs that user's Strava / Garmin with. The env values (STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET /
-- STRAVA_REFRESH_TOKEN, GARMIN_API_KEY) stay user 1's ONLY and are not stored here: a user with no row here has no provider
-- (a non-owner never falls back to the env). A Strava row holds that user's OWN Strava API app (client id + secret: an app may
-- be limited to one athlete); their rotating refresh token keeps living in strava_token (sql/003 + 016). A Garmin row holds the
-- API key and, optionally, the expiry date Garmin showed (the API never reports it). Written only by scripts/user.js
-- (strava | garmin <username>), never by a route; no function returns or logs a secret except the sync that uses it.
-- Deleting a user deletes their credentials. `updated_at` is how a running server notices a changed row and rebuilds that
-- user's sync. Runs once (schema_migrations ledger), in one transaction.
CREATE TABLE provider_credential (
  user_id          BIGINT       NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
  provider         TEXT         NOT NULL CHECK (provider IN ('strava', 'garmin')),
  client_id        TEXT         CHECK (client_id IS NULL OR char_length(client_id) BETWEEN 1 AND 256),
  client_secret    TEXT         CHECK (client_secret IS NULL OR char_length(client_secret) BETWEEN 1 AND 256),
  api_key          TEXT         CHECK (api_key IS NULL OR char_length(api_key) BETWEEN 1 AND 4096),
  api_key_expires  DATE,
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, provider),
  CHECK (
    (provider = 'strava' AND client_id IS NOT NULL AND client_secret IS NOT NULL AND api_key IS NULL AND api_key_expires IS NULL)
    OR (provider = 'garmin' AND api_key IS NOT NULL AND client_id IS NULL AND client_secret IS NULL)
  )
);
