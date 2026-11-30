/**
 * The Strava athlete snapshot's persistence (sql/004_athlete.sql + 005_athlete_refresh.sql + 016: one strava_athlete row per user) and the
 * reads over stored activities it needs (devices, gear ids). Plain `fn(pool, ...)` functions, the convention of
 * the Strava modules; the refresher and the /export/athlete handler (athlete.js) call them. No fetch here.
 */

import { assertUserId } from './tenancy.js'

/** @typedef {import('./db.js').Queryable} Queryable */
/**
 * The snapshot to store: Strava's athlete payload (untrusted JSON) and the shaped gear (athlete.js buildGear).
 * @typedef {{ athlete: Record<string, any> | null | undefined, gear: { bikes: object[], shoes: object[] } | null | undefined,
 *   gearScopeMissing: boolean, gearPartial?: boolean }} AthleteSnapshot
 */
/** One device seen on stored activities. @typedef {{ name: string, count: number, lastUsed: string | null }} Device */

/** @param {Queryable} pool @param {number} userId @param {AthleteSnapshot} snapshot */
export async function saveAthlete (pool, userId, { athlete, gear, gearScopeMissing, gearPartial = false }) {
  await pool.query(
    `INSERT INTO strava_athlete (user_id, fetched_at, athlete, gear, gear_scope_missing, gear_partial, last_ok_at, last_failure_at)
     VALUES ($5, now(), $1, $2, $3, $4, now(), NULL)
     ON CONFLICT (user_id) DO UPDATE
       SET fetched_at = now(), athlete = EXCLUDED.athlete, gear = EXCLUDED.gear,
           gear_scope_missing = EXCLUDED.gear_scope_missing, gear_partial = EXCLUDED.gear_partial,
           last_ok_at = now(), last_failure_at = NULL`,
    // stringified: node-postgres would turn a JS array into a PG array literal, not JSON
    [JSON.stringify(athlete ?? {}), JSON.stringify(gear ?? { bikes: [], shoes: [] }), Boolean(gearScopeMissing), Boolean(gearPartial), assertUserId(userId)]
  )
}

/** Stamps a failed refresh; before any snapshot exists it creates a row with no snapshot (fetched_at NULL). @param {Queryable} pool @param {number} userId @param {number} at epoch ms */
export async function recordAthleteFailure (pool, userId, at) {
  await pool.query(
    `INSERT INTO strava_athlete (user_id, fetched_at, athlete, last_failure_at) VALUES ($2, NULL, '{}', $1)
     ON CONFLICT (user_id) DO UPDATE SET last_failure_at = EXCLUDED.last_failure_at`,
    [new Date(at).toISOString(), assertUserId(userId)]
  )
}

/** The snapshot row, or null (untyped: toAthleteExport re-reads every field). @param {Queryable} pool @param {number} userId @returns {Promise<Record<string, any> | null>} */
export async function loadAthlete (pool, userId) {
  const { rows } = await pool.query('SELECT fetched_at, athlete, gear, gear_scope_missing, gear_partial, last_ok_at, last_failure_at FROM strava_athlete WHERE user_id = $1', [assertUserId(userId)])
  return rows[0] ?? null
}

/** Devices seen on stored activities (Strava's `device_name`), newest use first. @param {Queryable} pool @param {number} userId @returns {Promise<Device[]>} */
export async function listDevices (pool, userId) {
  const { rows } = await pool.query(
    `SELECT payload->>'device_name' AS name, count(*)::int AS count, max(payload->>'start_date_local') AS last
       FROM strava_activity
      WHERE user_id = $1 AND coalesce(payload->>'device_name', '') <> ''
      GROUP BY 1
      ORDER BY 3 DESC, 1 ASC`,
    [assertUserId(userId)]
  )
  return rows.map((r) => ({ name: r.name, count: Number(r.count) || 0, lastUsed: typeof r.last === 'string' ? r.last.slice(0, 10) : null }))
}

/** Gear ids referenced by the user's stored activities. @param {Queryable} pool @param {number} userId @returns {Promise<string[]>} */
export async function activityGearIds (pool, userId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT payload->>'gear_id' AS id
       FROM strava_activity
      WHERE user_id = $1 AND coalesce(payload->>'gear_id', '') <> ''
      ORDER BY 1`,
    [assertUserId(userId)]
  )
  return rows.map((r) => r.id)
}
