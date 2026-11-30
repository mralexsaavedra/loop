/**
 * The Garmin sync (optional: a user's own key, or the owner's GARMIN_API_KEY; docs/lan-services.md -> Garmin). Apart from the Strava
 * sync in every way: its own guard (sync.js guardSync, one run at a time per user), its own scheduler (provider-sync.js), its own status fields, so
 * a Garmin failure (a refused key, Garmin down) never touches the Strava pull, the build trigger or another route,
 * and what is already stored stays.
 *
 * A run walks the activity list newest first (garmin.js pullGarminActivities) and upserts every page as it arrives.
 * Until a full history walk has finished once (garmin_sync_state.history_complete) every run walks the whole list,
 * so a first pull cut short never leaves a gap; afterwards a run re-reads OVERLAP_DAYS before the newest stored
 * start. After an ok run a bounded backfill (not awaited) asks for the planned workout of at most WORKOUTS_PER_RUN
 * activities with no answer yet or a due retry (the HR backfill's back-off, hr-db.js), newest first.
 */
import { guardSync } from './sync.js'
import {
  createGarminClient, pullGarminActivities, fetchActivityWorkouts, compactWorkoutSteps, classifyGarminError, garminBaseUrl
} from './garmin.js'
import * as garminDb from './garmin-db.js'
import { assertUserId } from './tenancy.js'

export const OVERLAP_DAYS = 7
export const WORKOUTS_PER_RUN = 50
export const DEFAULT_GARMIN_SYNC_MINUTES = 60

/** @typedef {import('./garmin.js').FetchImpl} FetchImpl @typedef {import('./garmin.js').GarminError} GarminError */
/** @typedef {(line: string) => void} Log */
/** The slice of status.js the loop records into. @typedef {{ recordGarminOk: () => Promise<void>, recordGarminError: (code: string) => Promise<void> }} GarminStatus */
/** One backfill batch's outcome. @typedef {{ fetched: number, stored: number, retried: number, stop: 'rate_limited' | 'failed' | null }} WorkoutBackfillResult */
/** The persistence functions (garmin-db.js; tests pass fakes). @typedef {Pick<typeof garminDb, 'loadGarminState' | 'newestGarminStartMs' |
 *   'upsertGarminActivities' | 'saveGarminHistoryComplete' | 'pendingGarminWorkouts' | 'saveGarminWorkout' | 'saveGarminWorkoutFailure'>} GarminDb */

/**
 * `userId`: whose activities it stores (the composition layer passes it; there is no default). `credentials`
 * (provider-sync.js resolves them per user): the key this user's Garmin runs with; without it the env's GARMIN_API_KEY
 * (the single-user install, as before). The base URL is the install's (GARMIN_BASE_URL, tests).
 * @param {import('./db.js').Pool} pool @param {Record<string, string | undefined>} env
 * @param {{ userId: number, status?: GarminStatus | null, fetchImpl?: FetchImpl, log?: Log, db?: GarminDb, workoutsPerRun?: number,
 *   credentials?: { apiKey: string } }} options
 */
export function createGarminSync (pool, env, { userId, status = null, fetchImpl = fetch, log = console.log, db = garminDb, workoutsPerRun = WORKOUTS_PER_RUN, credentials }) {
  assertUserId(userId)
  const client = createGarminClient({ apiKey: String(credentials ? credentials.apiKey : env.GARMIN_API_KEY ?? '').trim(), baseUrl: garminBaseUrl(env), fetchImpl })

  async function run () {
    const state = await db.loadGarminState(pool, userId)
    const newest = state.historyComplete ? await db.newestGarminStartMs(pool, userId) : null
    const sinceMs = newest != null ? newest - OVERLAP_DAYS * 86_400_000 : null
    const { count, complete } = await pullGarminActivities(client, { sinceMs }, (batch) => db.upsertGarminActivities(pool, userId, batch))
    if (complete && !state.historyComplete) await db.saveGarminHistoryComplete(pool, userId)
    return { count, sinceMs }
  }

  /** @returns {Promise<WorkoutBackfillResult>} */
  async function backfillOnce () {
    /** @type {WorkoutBackfillResult} */
    const result = { fetched: 0, stored: 0, retried: 0, stop: null }
    for (const { id, attempts } of await db.pendingGarminWorkouts(pool, userId, workoutsPerRun)) {
      result.fetched += 1
      let workouts
      try {
        workouts = await fetchActivityWorkouts(client, id)
      } catch (thrown) {
        const err = /** @type {GarminError} */ (thrown)
        // a refused token and a rate limit hold for every activity: stop the batch, record nothing for this one
        if (err.status === 429) { result.stop = 'rate_limited'; break }
        if (classifyGarminError(err) === 'garmin_auth') { result.stop = 'failed'; break }
        await db.saveGarminWorkoutFailure(pool, userId, id, attempts + 1)
        result.retried += 1
        continue
      }
      await db.saveGarminWorkout(pool, userId, id, compactWorkoutSteps(workouts))
      result.stored += 1
    }
    return result
  }

  /** @type {Promise<WorkoutBackfillResult | null>} */
  let backfillRun = Promise.resolve(null)
  let backfilling = false
  function backfill () {
    if (backfilling) return backfillRun
    backfilling = true
    backfillRun = backfillOnce()
      .then((r) => { log(JSON.stringify({ event: 'garmin_workouts', ...r })); return r }, (err) => {
        log(JSON.stringify({ event: 'garmin_workouts_failed', code: classifyGarminError(err) }))
        return null
      })
      .finally(() => { backfilling = false })
    return backfillRun
  }

  // guardSync records through the Strava-named recorder: this adapter sends the outcome to the Garmin fields, with
  // the Garmin code of the run's own error (guardSync hands over a Strava classification only)
  /** @type {unknown} */
  let lastError = null
  const runAndKeepError = async () => {
    try {
      return await run()
    } catch (err) {
      lastError = err
      throw err
    }
  }
  const recorder = status && {
    recordStravaOk: () => status.recordGarminOk(),
    recordStravaError: () => status.recordGarminError(classifyGarminError(/** @type {GarminError} */ (lastError)))
  }

  return {
    runOnce: guardSync(runAndKeepError, { status: recorder, afterOk: backfill, log }),
    /** The latest background workout backfill; resolves, never rejects. */
    backfillIdle: () => backfillRun
  }
}
