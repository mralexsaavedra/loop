/**
 * Sync freshness for GET /sync/status and /healthz. Holds ONLY timestamps,
 * sequence numbers, COARSE error codes (STATUS_CODES) and whether Strava is
 * configured. The endpoint is unauthenticated, so nothing here may ever carry
 * health data or raw error text: messages go to the logs, codes come here.
 *
 * State lives in memory and is persisted to the single-row `sync_status` table
 * (sql/003_sync.sql) so a restart keeps it, including the last Strava success
 * that drives the 6 h degraded check. The last Shortcut time is read live as
 * MAX(received_at). The snapshot is cached for SNAPSHOT_TTL_MS so polling (or
 * a flood) costs at most one DB read per 5 s.
 *
 * Garmin (optional, garmin-sync.js): only when `garminConfigured`, its last success and coarse code
 * (garmin_auth / garmin_network / garmin_other) live in their own row (garmin_sync_state, sql/015_garmin.sql,
 * through garmin-db.js), never in the Strava fields, and never degrade /healthz. `garminKeyExpires` is the
 * owner-given GARMIN_API_KEY_EXPIRES date (the API does not report it), already validated (garmin.js).
 *
 * Which providers a user HAS is per user (provider-sync.js): with `providers` (an async lookup of that user's credentials, ids
 * and a date only), `stravaConfigured`, `garminConfigured` and `garminKeyExpires` come from it; the static options are what a
 * single-user composition passes and what answers while the lookup fails.
 */
import { saveSyncStatus, loadSyncStatus } from './sync-status-db.js'
import { loadGarminState, saveGarminStatus } from './garmin-db.js'
import { lastRawPayloadAt } from './raw-payload-db.js'
import { assertUserId } from './tenancy.js'

export const STRAVA_STALE_MS = 6 * 3_600_000
export const SNAPSHOT_TTL_MS = 5000
export const STATUS_CODES = new Set(['strava_auth', 'strava_network', 'strava_other', 'strava_token_save', 'trigger_write', 'build',
  'garmin_auth', 'garmin_network', 'garmin_other'])
// the trigger's codes: trigger_write = the host trigger file could not be written; build = the in-container build
// (container mode, builder.js) exited non-zero or could not start
const TRIGGER_CODES = new Set(['trigger_write', 'build'])
const STRAVA_PULL_CODES = new Set(['strava_auth', 'strava_network', 'strava_other'])
const GARMIN_CODES = new Set(['garmin_auth', 'garmin_network', 'garmin_other'])

/** The in-memory sync state (persisted by sync-status-db.js): ISO times, sequence numbers and coarse codes only.
 * @typedef {{ stravaOkAt: string | null, stravaError: string | null, stravaErrorAt: string | null,
 *   tokenSaveFailed: boolean, triggerAt: string | null, triggerSeq: number, triggerError: string | null,
 *   triggerErrorSeq: number | null }} SyncState */
/** GET /sync/status's body. @typedef {{ lastShortcutAt: string | null, lastStravaOkAt: string | null,
 *   lastStravaError: string | null, lastTriggerAt: string | null, lastTriggerError: string | null,
 *   lastTriggerErrorSeq: number | null, triggerSeq: number, stravaConfigured: boolean, garminConfigured: boolean,
 *   lastGarminOkAt: string | null, lastGarminError: string | null, garminKeyExpires: string | null }} SyncSnapshot */

/** @param {unknown} value a timestamp (Date, string or epoch ms) @returns {string | null} */
function toIso (value) {
  if (value == null) return null
  const d = new Date(/** @type {string | number | Date} */ (value))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** @param {unknown} value @returns {number} */
function toSeq (value) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

/** Anything that is not a known pull code (e.g. a raw message) becomes strava_other. */
/** @param {unknown} value @returns {string} */
function pullCode (value) {
  // has() of a non-string is simply false, so the cast never lets one through
  const code = /** @type {string} */ (value)
  return STRAVA_PULL_CODES.has(code) ? code : 'strava_other'
}

/** A Garmin code, or garmin_other for anything else. @param {unknown} value @returns {string} */
function garminCode (value) {
  const code = /** @type {string} */ (value)
  return GARMIN_CODES.has(code) ? code : 'garmin_other'
}

/** Which providers a user has (provider-sync.js providersOf). @typedef {{ strava: boolean, garmin: boolean, garminKeyExpires: string | null }} ProvidersOf */

/**
 * `userId`: whose freshness this tracks (the composition layer passes it; there is no default).
 * @param {{ pool: import('./db.js').Queryable, userId: number, stravaConfigured?: unknown, garminConfigured?: unknown,
 *   garminKeyExpires?: string | null, providers?: (() => Promise<ProvidersOf>) | null, now?: () => number,
 *   readTriggerSeq?: (() => Promise<number>) | null, log?: (line: string) => void }} options
 */
export function createSyncStatus ({ pool, userId, stravaConfigured, garminConfigured = false, garminKeyExpires = null, providers = null, now = Date.now, readTriggerSeq = null, log = console.log }) {
  assertUserId(userId)
  /** The Garmin freshness (its own row; only touched when configured). @type {import('./garmin-db.js').GarminStatusState} */
  const garmin = { okAt: null, error: null, errorAt: null }
  let garminLoaded = !garminConfigured && !providers
  /** The last successful answer of `providers` (null until one, or without one). @type {ProvidersOf | null} */
  let provided = null
  const stravaOn = () => (provided ? provided.strava : Boolean(stravaConfigured))
  const garminOn = () => (provided ? provided.garmin : Boolean(garminConfigured))

  async function refreshProviders () {
    if (!providers) return
    try {
      provided = await providers()
      changed()
    } catch (err) {
      log(JSON.stringify({ event: 'provider_status_failed', message: /** @type {Error} */ (err).message }))
    }
  }
  /** @type {SyncState} */
  const state = {
    stravaOkAt: null,
    stravaError: null,
    stravaErrorAt: null,
    tokenSaveFailed: false,
    triggerAt: null,
    triggerSeq: 0,
    triggerError: null,
    triggerErrorSeq: null
  }
  let loaded = false
  /** @type {{ at: number, value: SyncSnapshot } | null} */
  let cache = null

  function changed () { cache = null }

  async function persist () {
    try {
      await saveSyncStatus(pool, userId, state)
    } catch (err) {
      // Freshness bookkeeping must never fail a sync or a request.
      log(JSON.stringify({ event: 'sync_status_persist_failed', message: /** @type {Error} */ (err).message }))
    }
  }

  async function persistGarmin () {
    try {
      await saveGarminStatus(pool, userId, garmin)
    } catch (err) {
      log(JSON.stringify({ event: 'garmin_status_persist_failed', message: /** @type {Error} */ (err).message }))
    }
  }

  // its own read, apart from the main row: a missing Garmin table (its optional migration failed) never hides the rest
  async function loadGarmin () {
    try {
      const row = await loadGarminState(pool, userId)
      garminLoaded = true
      changed()
      garmin.okAt = garmin.okAt ?? row.okAt
      if (garmin.error == null && row.error != null) {
        garmin.error = garminCode(row.error)
        garmin.errorAt = row.errorAt
      }
    } catch (err) {
      log(JSON.stringify({ event: 'garmin_status_load_failed', message: /** @type {Error} */ (err).message }))
    }
  }

  async function load () {
    await refreshProviders()
    if (!garminLoaded && garminOn()) await loadGarmin()
    const fileSeq = readTriggerSeq ? toSeq(await readTriggerSeq().catch(() => 0)) : 0
    state.triggerSeq = Math.max(state.triggerSeq, fileSeq)
    try {
      const row = await loadSyncStatus(pool, userId)
      loaded = true
      changed()
      if (!row) return
      // in-memory values recorded before a (retried) load win over the DB copy
      state.stravaOkAt = state.stravaOkAt ?? toIso(row.last_strava_ok_at)
      if (state.stravaError == null && row.last_strava_error != null) {
        state.stravaError = pullCode(row.last_strava_error)
        state.stravaErrorAt = toIso(row.last_strava_error_at)
      }
      state.triggerAt = state.triggerAt ?? toIso(row.last_trigger_at)
      state.triggerSeq = Math.max(state.triggerSeq, toSeq(row.trigger_seq))
      if (state.triggerError == null && TRIGGER_CODES.has(row.last_trigger_error)) {
        state.triggerError = row.last_trigger_error
        state.triggerErrorSeq = row.last_trigger_error_seq == null ? null : toSeq(row.last_trigger_error_seq)
      }
      state.tokenSaveFailed = state.tokenSaveFailed || row.strava_token_save_failed === true
    } catch (err) {
      log(JSON.stringify({ event: 'sync_status_load_failed', message: /** @type {Error} */ (err).message }))
    }
  }

  return {
    /** Never throws; a failure is logged and the load is retried on the next snapshot. */
    load,

    currentSeq () { return state.triggerSeq },

    /** When the last trigger write was recorded (epoch ms), or null; seeds the boot recovery's min interval. */
    lastTriggerAtMs () {
      const t = state.triggerAt ? Date.parse(state.triggerAt) : NaN
      return Number.isFinite(t) ? t : null
    },

    /** Synchronous increment (so two concurrent clicks can never share a new seq); persisted best-effort. */
    nextTriggerSeq () {
      state.triggerSeq += 1
      changed()
      persist()
      return state.triggerSeq
    },

    /** @param {number} ms */
    stravaFresh (ms) {
      return state.stravaOkAt != null && now() - Date.parse(state.stravaOkAt) < ms
    },

    async recordStravaOk () {
      state.stravaOkAt = new Date(now()).toISOString()
      state.stravaError = null
      state.stravaErrorAt = null
      changed()
      await persist()
    },

    /** `code` should be one of strava_auth / strava_network / strava_other; anything else is coerced. */
    /** @param {unknown} code */
    async recordStravaError (code) {
      state.stravaError = pullCode(code)
      state.stravaErrorAt = new Date(now()).toISOString()
      changed()
      await persist()
    },

    /** @param {number} ms */
    garminFresh (ms) {
      return garmin.okAt != null && now() - Date.parse(garmin.okAt) < ms
    },

    async recordGarminOk () {
      garmin.okAt = new Date(now()).toISOString()
      garmin.error = null
      garmin.errorAt = null
      changed()
      await persistGarmin()
    },

    /** `code` should be garmin_auth / garmin_network / garmin_other; anything else is coerced to garmin_other. */
    /** @param {unknown} code */
    async recordGarminError (code) {
      garmin.error = garminCode(code)
      garmin.errorAt = new Date(now()).toISOString()
      changed()
      await persistGarmin()
    },

    /** @param {boolean} ok */
    async recordTokenSave (ok) {
      state.tokenSaveFailed = !ok
      changed()
      await persist()
    },

    /** @param {number} seq */
    async recordTrigger (seq) {
      state.triggerAt = new Date(now()).toISOString()
      if (state.triggerErrorSeq == null || state.triggerErrorSeq <= seq) {
        state.triggerError = null
        state.triggerErrorSeq = null
      }
      changed()
      await persist()
    },

    /** `code`: trigger_write (default) or build; anything else is coerced to trigger_write. */
    /** @param {number} seq @param {string} [code] */
    async recordTriggerError (seq, code = 'trigger_write') {
      state.triggerError = TRIGGER_CODES.has(code) ? code : 'trigger_write'
      state.triggerErrorSeq = seq
      changed()
      await persist()
    },

    /** @returns {Promise<SyncSnapshot>} */
    async snapshot () {
      const t = now()
      if (cache && t - cache.at < SNAPSHOT_TTL_MS) return cache.value
      if (!loaded) await load()
      else {
        await refreshProviders()
        if (!garminLoaded && garminOn()) await loadGarmin()
      }
      let lastShortcutAt = null
      try {
        lastShortcutAt = toIso(await lastRawPayloadAt(pool, userId))
      } catch (err) {
        log(JSON.stringify({ event: 'sync_status_read_failed', message: /** @type {Error} */ (err).message }))
      }
      const value = {
        lastShortcutAt,
        lastStravaOkAt: state.stravaOkAt,
        lastStravaError: state.stravaError ?? (state.tokenSaveFailed ? 'strava_token_save' : null),
        lastTriggerAt: state.triggerAt,
        lastTriggerError: state.triggerError,
        lastTriggerErrorSeq: state.triggerErrorSeq,
        triggerSeq: state.triggerSeq,
        stravaConfigured: stravaOn(),
        garminConfigured: garminOn(),
        lastGarminOkAt: garmin.okAt,
        lastGarminError: garmin.error,
        garminKeyExpires: garminOn() ? (provided ? provided.garminKeyExpires : garminKeyExpires) : null
      }
      cache = { at: t, value }
      return value
    },

    /**
     * Degraded = Strava configured and no success within 6 h, measured from the
     * PERSISTED last success. Never succeeded counts as degraded: a restart
     * loop must not hide a permanently broken token behind a fresh grace period.
     */
    health () {
      if (!stravaOn()) return { degraded: false }
      const okAt = state.stravaOkAt ? Date.parse(state.stravaOkAt) : null
      return okAt == null || now() - okAt > STRAVA_STALE_MS ? { degraded: true, reason: 'strava_stale' } : { degraded: false }
    }
  }
}

/**
 * The per-user freshness readers (server.js builds one and uses it for GET /sync/status, for every user's sync trigger
 * and for the page build's failure report): the default user's is the LIVE `defaultStatus` (the Strava / Garmin loops run
 * for that user); any other user gets a status of their own, built once and kept: their last Shortcut payload and their
 * own sync_status row (the sequence number, the last build's outcome). No provider is theirs yet, so those fields stay at
 * their idle values. `providersFor(userId)` (optional; provider-sync.js) is that user's lookup of which providers they have: the
 * Strava / Garmin fields of their status are theirs, never another user's or the env's (the env is the owner's, resolved there).
 * `readTriggerSeqFor(userId)` (optional) is that user's way to read the sequence their last publish
 * recorded (their site dir's status.json), the same seed the default user gets from `readTriggerSeq`. A bad id throws
 * (assertUserId), which the route turns into a 500, never another user's snapshot.
 * @param {{ pool: import('./db.js').Queryable, defaultUserId: number, defaultStatus: ReturnType<typeof createSyncStatus>,
 *   readTriggerSeqFor?: ((userId: number) => () => Promise<number>) | null,
 *   providersFor?: ((userId: number) => () => Promise<ProvidersOf>) | null, now?: () => number, log?: (line: string) => void }} options
 * @returns {(userId: number) => ReturnType<typeof createSyncStatus>}
 */
export function createStatusFor ({ pool, defaultUserId, defaultStatus, readTriggerSeqFor = null, providersFor = null, now, log }) {
  /** @type {Map<number, ReturnType<typeof createSyncStatus>>} */
  const readers = new Map()
  return (userId) => {
    assertUserId(userId)
    if (userId === defaultUserId) return defaultStatus
    let reader = readers.get(userId)
    if (!reader) {
      reader = createSyncStatus({ pool, userId, stravaConfigured: false, garminConfigured: false, providers: providersFor ? providersFor(userId) : null, readTriggerSeq: readTriggerSeqFor ? readTriggerSeqFor(userId) : null, ...(now ? { now } : {}), ...(log ? { log } : {}) })
      readers.set(userId, reader)
    }
    return reader
  }
}
