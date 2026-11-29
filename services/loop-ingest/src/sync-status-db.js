/**
 * The freshness bookkeeping's persistence (sql/003_sync.sql + 016: one sync_status row per user). status.js keeps the
 * state in memory and decides what wins; these functions only write and read the row (callers catch their errors:
 * bookkeeping must never fail a sync or a request).
 */

import { assertUserId } from './tenancy.js'

/** @typedef {import('./db.js').Queryable} Queryable */
/**
 * status.js's in-memory freshness state, as written to the row (times are ISO strings).
 * @typedef {{ stravaOkAt: string | null, stravaError: string | null, stravaErrorAt: string | null,
 *   tokenSaveFailed: boolean, triggerAt: string | null, triggerSeq: number, triggerError: string | null,
 *   triggerErrorSeq: number | null }} SyncStatusState
 */

/** Writes the user's in-memory state (the user's row is created on the first write); `trigger_seq` only ever grows (GREATEST).
 * @param {Queryable} pool @param {number} userId @param {SyncStatusState} state */
export async function saveSyncStatus (pool, userId, state) {
  await pool.query(
    `INSERT INTO sync_status (user_id, last_strava_ok_at, last_strava_error, last_strava_error_at,
                              last_trigger_at, trigger_seq, last_trigger_error, last_trigger_error_seq, strava_token_save_failed)
     VALUES ($9, $1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (user_id) DO UPDATE
       SET last_strava_ok_at = EXCLUDED.last_strava_ok_at, last_strava_error = EXCLUDED.last_strava_error,
           last_strava_error_at = EXCLUDED.last_strava_error_at, last_trigger_at = EXCLUDED.last_trigger_at,
           trigger_seq = GREATEST(sync_status.trigger_seq, EXCLUDED.trigger_seq),
           last_trigger_error = EXCLUDED.last_trigger_error, last_trigger_error_seq = EXCLUDED.last_trigger_error_seq,
           strava_token_save_failed = EXCLUDED.strava_token_save_failed`,
    [state.stravaOkAt, state.stravaError, state.stravaErrorAt, state.triggerAt, state.triggerSeq,
      state.triggerError, state.triggerErrorSeq, state.tokenSaveFailed, assertUserId(userId)]
  )
}

/**
 * The user's stored row, or undefined before the first write (an untyped row: status.js re-reads every field).
 * @param {Queryable} pool @param {number} userId @returns {Promise<Record<string, any> | undefined>}
 */
export async function loadSyncStatus (pool, userId) {
  const { rows } = await pool.query(
    `SELECT last_strava_ok_at, last_strava_error, last_strava_error_at, last_trigger_at, trigger_seq,
                last_trigger_error, last_trigger_error_seq, strava_token_save_failed
           FROM sync_status WHERE user_id = $1`,
    [assertUserId(userId)]
  )
  return rows[0]
}
