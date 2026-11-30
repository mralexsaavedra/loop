/**
 * The providers' credentials per user (sql/025_provider_credential.sql). Only SQL lives here; provider-sync.js decides
 * which credentials a user's sync runs with. Every function takes the user's id explicitly (assertUserId), and every
 * statement is scoped by `user_id`: one user's row is never read, changed or removed through another's id.
 *
 * Secrets: `get` is the one function that returns them (the sync object that uses them is its only caller);
 * `listUsers` and `describe` return ids, versions and the Garmin expiry date only, so a status, a log line or a
 * listing built from them can never carry a secret. Nothing here logs.
 */
import { assertUserId } from './tenancy.js'

/** @typedef {import('./db.js').Queryable} Queryable */
/** @typedef {'strava' | 'garmin'} Provider */
/** `version` changes whenever the row is written (updated_at as text, microseconds kept): a running server compares it to rebuild a sync.
 * @typedef {{ provider: 'strava', clientId: string, clientSecret: string, version: string }} StravaCredential
 * @typedef {{ provider: 'garmin', apiKey: string, expires: string | null, version: string }} GarminCredential */

/** @param {unknown} provider @returns {Provider} */
function assertProvider (provider) {
  if (provider !== 'strava' && provider !== 'garmin') throw new TypeError('provider must be strava or garmin')
  return provider
}

/** @param {Queryable & Partial<Pick<import('./db.js').Pool, 'connect'>>} pool `connect` is needed only by `connectStrava` */
export function createProviderCredentialStore (pool) {
  return {
    /** The user's credential for the provider, or null (no row = that user has none). @param {number} userId @param {Provider} provider
     * @returns {Promise<StravaCredential | GarminCredential | null>} */
    async get (userId, provider) {
      const { rows } = await pool.query(
        `SELECT client_id, client_secret, api_key, to_char(api_key_expires, 'YYYY-MM-DD') AS expires, updated_at::text AS version
           FROM provider_credential WHERE user_id = $1 AND provider = $2`,
        [assertUserId(userId), assertProvider(provider)]
      )
      const r = rows[0]
      if (!r) return null
      return provider === 'strava'
        ? { provider: 'strava', clientId: r.client_id, clientSecret: r.client_secret, version: r.version }
        : { provider: 'garmin', apiKey: r.api_key, expires: r.expires ?? null, version: r.version }
    },

    /** Stores (or replaces) the user's own Strava API app. @param {number} userId @param {{ clientId: string, clientSecret: string }} app */
    async setStrava (userId, { clientId, clientSecret }) {
      await pool.query(
        `INSERT INTO provider_credential (user_id, provider, client_id, client_secret, updated_at) VALUES ($1, 'strava', $2, $3, now())
         ON CONFLICT (user_id, provider) DO UPDATE SET client_id = EXCLUDED.client_id, client_secret = EXCLUDED.client_secret, updated_at = now()`,
        [assertUserId(userId), clientId, clientSecret]
      )
    },

    /** Connects the user's Strava: their refresh token (`strava_token`, what the sync's token store keeps) and their app (the credential
     * row) in ONE transaction: both or neither, so a failure of the second leaves no orphan token over the previous state.
     * @param {number} userId @param {{ clientId: string, clientSecret: string }} app @param {string} refreshToken @returns {Promise<void>} */
    async connectStrava (userId, { clientId, clientSecret }, refreshToken) {
      assertUserId(userId)
      if (!pool.connect) throw new Error('connectStrava needs a pool')
      const client = await pool.connect()
      let failure
      try {
        await client.query('BEGIN')
        await client.query(
          `INSERT INTO strava_token (user_id, refresh_token, updated_at) VALUES ($1, $2, now())
           ON CONFLICT (user_id) DO UPDATE SET refresh_token = EXCLUDED.refresh_token, updated_at = now()`,
          [userId, refreshToken]
        )
        await client.query(
          `INSERT INTO provider_credential (user_id, provider, client_id, client_secret, updated_at) VALUES ($1, 'strava', $2, $3, now())
           ON CONFLICT (user_id, provider) DO UPDATE SET client_id = EXCLUDED.client_id, client_secret = EXCLUDED.client_secret, updated_at = now()`,
          [userId, clientId, clientSecret]
        )
        await client.query('COMMIT')
      } catch (err) {
        failure = err
        // on a dead connection the ROLLBACK throws too: never let it hide the original error
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release(failure)
      }
    },

    /** Stores (or replaces) the user's Garmin key; `expires` = YYYY-MM-DD or null. @param {number} userId @param {{ apiKey: string, expires?: string | null }} key */
    async setGarmin (userId, { apiKey, expires = null }) {
      await pool.query(
        `INSERT INTO provider_credential (user_id, provider, api_key, api_key_expires, updated_at) VALUES ($1, 'garmin', $2, $3, now())
         ON CONFLICT (user_id, provider) DO UPDATE SET api_key = EXCLUDED.api_key, api_key_expires = EXCLUDED.api_key_expires, updated_at = now()`,
        [assertUserId(userId), apiKey, expires]
      )
    },

    /** Removes the user's credential; whether there was one. Removing a Strava credential also removes that user's stored refresh
     * token (it belongs to the removed app), in the same statement and only when the credential row existed (an owner on the env
     * values has no row: their stored token is untouched). @param {number} userId @param {Provider} provider @returns {Promise<boolean>} */
    async remove (userId, provider) {
      const { rows } = await pool.query(
        `WITH c AS (DELETE FROM provider_credential WHERE user_id = $1 AND provider = $2 RETURNING 1),
              t AS (DELETE FROM strava_token WHERE user_id = $1 AND $2 = 'strava' AND EXISTS (SELECT 1 FROM c))
         SELECT count(*)::int AS n FROM c`,
        [assertUserId(userId), assertProvider(provider)]
      )
      return rows[0].n > 0
    },

    /** The users that have a credential for the provider, ascending (ids only). @param {Provider} provider @returns {Promise<number[]>} */
    async listUsers (provider) {
      const { rows } = await pool.query('SELECT user_id FROM provider_credential WHERE provider = $1 ORDER BY user_id', [assertProvider(provider)])
      return rows.map((r) => Number(r.user_id))
    }
  }
}

/** @typedef {ReturnType<typeof createProviderCredentialStore>} ProviderCredentialStore */
