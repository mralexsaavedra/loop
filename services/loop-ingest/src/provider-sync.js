/**
 * The providers (Strava, Garmin) per user, composed (server.js calls createProviderSyncs once; docs/lan-services.md ->
 * Strava and Garmin per user).
 *
 * WHICH credentials a user's sync runs with is decided here and nowhere else:
 *   - the user's own row in provider_credential (provider-credentials-db.js) wins;
 *   - without one, the env values (STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET / STRAVA_REFRESH_TOKEN, GARMIN_API_KEY /
 *     GARMIN_API_KEY_EXPIRES) are the OWNER's (user 1) and nobody else's: an install with only env values behaves
 *     exactly as before, and a non-owner NEVER falls back to them. When a row wins for the owner, the env refresh token
 *     is not used either (it belongs to the env's Strava app, not to the stored one);
 *   - no row and not the owner (or no env): no provider for that user (`get` answers null, the routes answer "not configured").
 *
 * One sync object per user with credentials (createStravaSync / createGarminSync, unchanged apart from where they get their
 * credentials), built lazily on first use and rebuilt when that user's credential row changes (its `version`, updated_at).
 * Their guard (one in-flight run per user), their Strava token and HR-backfill budget and their status are per user already.
 *
 * ONE scheduler per provider (startStravaLoop / startGarminLoop) walks the users that have credentials, one after the other
 * each interval: never two pulls of one provider at once, one user's failure is logged and never stops the next, a stop ends the
 * walk before the next user, the timer is unref'd and no promise it starts can reject unhandled.
 *
 * No secret leaves this module: it logs ids, counts and coarse codes only.
 */
import { createProviderCredentialStore } from './provider-credentials-db.js'
import { createStravaSync, isConfigured as stravaEnvConfigured } from './sync.js'
import { createGarminSync } from './garmin-sync.js'
import { isGarminConfigured, garminKeyExpires, classifyGarminError } from './garmin.js'
import { assertUserId } from './tenancy.js'

/** @typedef {import('./db.js').Pool} Pool @typedef {(line: string) => void} Log */
/** @typedef {import('./provider-credentials-db.js').ProviderCredentialStore} CredentialStore */
/** A user's resolved credentials: where they came from, a `version` that changes when they do, what the sync is built with.
 * @template C @typedef {{ version: string, creds: C, keyExpires: string | null }} Resolved */

/** How long a new sync object waits for the previous object's in-flight run of the same user before it proceeds anyway. */
const PREVIOUS_RUN_WAIT_MS = 120_000

/**
 * The registry of ONE provider's sync objects.
 * @template C, S
 * @param {{ provider: 'strava' | 'garmin', ownerId: number, store: CredentialStore,
 *   fromRow: (row: any) => { creds: C, keyExpires: string | null },
 *   fromEnv: () => { creds: C, keyExpires: string | null } | null,
 *   build: (userId: number, creds: C) => S, log: Log,
 *   previousRunWaitMs?: number, setTimer?: (fn: () => void, ms: number) => any, clearTimer?: (timer: any) => void }} options
 * `previousRunWaitMs`, `setTimer`, `clearTimer`: the bound on waiting behind a previous object's run (default 2 minutes) and its timer (injectable for tests).
 */
export function createRegistry ({ provider, ownerId, store, fromRow, fromEnv, build, log, previousRunWaitMs = PREVIOUS_RUN_WAIT_MS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  /** @type {Map<number, { version: string, sync: S }>} */
  const entries = new Map()
  /** @type {Map<number, boolean>} what the last resolution said (read synchronously by the trigger's mode and the health check) */
  const configured = new Map([[ownerId, fromEnv() !== null]])
  /** Reads are numbered per user: the answer of a read that STARTED before one already applied is stale and changes nothing.
   * @type {Map<number, number>} */
  const started = new Map()
  /** @type {Map<number, number>} */
  const applied = new Map()
  /** The settled promise (never rejects) of the run in flight on ANY sync object of a user: one in-flight run per USER across rebuilds.
   * @type {Map<number, Promise<void>>} */
  const flights = new Map()
  /** @param {string} event @param {unknown} err */
  const say = (event, err) => { try { log(JSON.stringify({ event, provider, message: /** @type {Error} */ (err).message })) } catch { /* the log itself failed */ } }

  /** @param {number} userId @returns {Promise<Resolved<C> | null>} */
  async function resolve (userId) {
    assertUserId(userId)
    const row = await store.get(userId, provider)
    if (row) {
      const r = fromRow(row)
      return { version: `db:${row.version}`, ...r }
    }
    const env = userId === ownerId ? fromEnv() : null
    return env ? { version: 'env', ...env } : null
  }

  /**
   * The user's sync with its `runOnce` ordered behind the user's previous object's run: a credential change builds a new object (a
   * new `guardSync`), and two pulls of one user must never overlap (the rotating Strava refresh token). Callers of one object still
   * share its one run (that object's own guard); the wait ends whatever the earlier run's outcome, and its error stays its caller's.
   * The wait is bounded (`previousRunWaitMs`): a run that never settles must not hold the user's pulls for ever, so after the bound
   * one line is logged and the new run proceeds. The object is the built one itself (prototype members, getters and live values
   * stay); only `runOnce` is replaced.
   * @param {number} userId @param {S} sync @returns {S}
   */
  function serialised (userId, sync) {
    const target = /** @type {any} */ (sync)
    const inner = /** @type {() => Promise<unknown>} */ (target.runOnce)
    /** @type {Promise<unknown> | null} */
    let mine = null
    /** Resolves when `before` settled or the bound passed (once, with one line). @param {Promise<void>} before @returns {Promise<void>} */
    const waitFor = (before) => new Promise((resolve) => {
      /** @type {any} */
      let timer = null
      const done = () => { if (timer) clearTimer(timer); resolve() }
      timer = setTimer(() => {
        timer = null
        try { log(JSON.stringify({ event: 'provider_previous_run_timeout', provider, user: userId })) } catch { /* the log itself failed */ }
        resolve()
      }, previousRunWaitMs)
      timer?.unref?.()
      before.then(done, done)
    })
    Object.defineProperty(target, 'runOnce', {
      configurable: true,
      writable: true,
      enumerable: true,
      value () {
        if (mine) return mine
        const before = flights.get(userId)
        const run = before ? waitFor(before).then(() => inner.call(sync)) : inner.call(sync)
        const settled = run.then(() => {}, () => {}).then(() => {
          if (flights.get(userId) === settled) flights.delete(userId)
          if (mine === run) mine = null
        })
        mine = run
        flights.set(userId, settled)
        return run
      }
    })
    return sync
  }

  return {
    /** The user's sync, built on first use and rebuilt when their credentials changed; null when they have none.
     * Rejects when the credentials cannot be read (the caller decides: a route answers 500, the scheduler logs it).
     * @param {number} userId @returns {Promise<S | null>} */
    async get (userId) {
      const ticket = (started.get(userId) ?? 0) + 1
      started.set(userId, ticket)
      let r
      try {
        r = await resolve(userId)
      } catch (err) {
        say('provider_credentials_read_failed', err)
        throw err
      }
      // a newer read answered first (the credentials changed meanwhile): keep what it decided, never build from the older row
      if ((applied.get(userId) ?? 0) > ticket) return entries.get(userId)?.sync ?? null
      applied.set(userId, ticket)
      configured.set(userId, r !== null)
      if (!r) {
        entries.delete(userId)
        return null
      }
      // check and set in one synchronous step: two concurrent callers never build two sync objects (two guards) for one version
      const kept = entries.get(userId)
      if (kept && kept.version === r.version) return kept.sync
      const sync = serialised(userId, build(userId, r.creds))
      entries.set(userId, { version: r.version, sync })
      return sync
    },

    /** Whether the last look said this user has credentials (no I/O). @param {number} userId */
    known: (userId) => configured.get(userId) === true,

    /** Looks again (their credentials may have changed); never rejects. @param {number} userId @returns {Promise<boolean>} */
    async refresh (userId) {
      try {
        return (await this.get(userId)) !== null
      } catch {
        return this.known(userId)
      }
    },

    /** Configured + the Garmin key's expiry date, for the user's status. @param {number} userId @returns {Promise<{ configured: boolean, keyExpires: string | null }>} */
    async describe (userId) {
      const r = await resolve(userId)
      configured.set(userId, r !== null)
      return { configured: r !== null, keyExpires: r ? r.keyExpires : null }
    },

    /** The users that have credentials, ascending: the rows' users plus the owner when the env has them. @returns {Promise<number[]>} */
    async users () {
      /** @type {number[]} */
      let listed = []
      try {
        listed = await store.listUsers(provider)
      } catch (err) {
        // the env-only owner never depended on that table: still pulled; the others wait for the next tick. Without env values nothing is left to walk: it rejects, and the scheduler logs that once
        if (!fromEnv()) throw err
        say('provider_credentials_list_failed', err)
      }
      const ids = new Set(listed)
      if (fromEnv()) ids.add(ownerId)
      return [...ids].sort((a, b) => a - b)
    }
  }
}

/**
 * @param {{ pool: Pool, env: Record<string, string | undefined>, ownerId: number,
 *   statusFor: (userId: number) => any, store?: CredentialStore, garminAvailable?: () => boolean,
 *   fetchImpl?: typeof fetch, log?: Log }} options
 * `statusFor(userId)`: that user's freshness status (status.js createStatusFor); read when their sync is built, so it may be
 * composed after this. `garminAvailable()`: whether the optional garmin tables exist (the group's migration ran).
 */
export function createProviderSyncs ({ pool, env, ownerId, statusFor, store = createProviderCredentialStore(pool), garminAvailable = () => true, fetchImpl = fetch, log = console.log }) {
  assertUserId(ownerId)
  const strava = createRegistry({
    provider: 'strava',
    ownerId,
    store,
    fromRow: (row) => ({ creds: { clientId: row.clientId, clientSecret: row.clientSecret }, keyExpires: null }),
    // the env's three values are the owner's; the refresh token is the bootstrap of THEIR app only
    fromEnv: () => (stravaEnvConfigured(env)
      ? { creds: { clientId: env.STRAVA_CLIENT_ID, clientSecret: env.STRAVA_CLIENT_SECRET, refreshToken: env.STRAVA_REFRESH_TOKEN }, keyExpires: null }
      : null),
    build: (userId, creds) => createStravaSync(pool, env, { userId, status: statusFor(userId), fetchImpl, log, credentials: creds }),
    log
  })
  const garmin = createRegistry({
    provider: 'garmin',
    ownerId,
    store,
    fromRow: (row) => ({ creds: { apiKey: String(row.apiKey).trim() }, keyExpires: row.expires ?? null }),
    fromEnv: () => (isGarminConfigured(env) ? { creds: { apiKey: String(env.GARMIN_API_KEY).trim() }, keyExpires: garminKeyExpires(env) } : null),
    build: (userId, creds) => createGarminSync(pool, env, { userId, status: statusFor(userId), fetchImpl, log, credentials: creds }),
    log
  })

  return {
    strava,
    garmin,
    garminAvailable,

    /** What a user's status reports: which providers they have and their Garmin key's expiry. @param {number} userId */
    async providersOf (userId) {
      const [s, g] = await Promise.all([strava.describe(userId), garmin.describe(userId)])
      return { strava: s.configured, garmin: g.configured, garminKeyExpires: g.keyExpires }
    },

    /** The pulls a user's POST /sync may start (trigger.js createSyncTrigger options). The trigger's mode follows what the last
     * look said (`has*`); a run resolves the user's own sync and does nothing for a user who has none. @param {number} userId */
    triggerOptions (userId) {
      assertUserId(userId)
      return {
        runStrava: async () => (await strava.get(userId))?.runOnce(),
        hasStrava: () => strava.known(userId),
        runGarmin: async () => (garminAvailable() ? (await garmin.get(userId))?.runOnce() : undefined),
        hasGarmin: () => garmin.known(userId)
      }
    },

    /** Looks at the user's credentials again, both providers; never rejects. @param {number} userId @returns {Promise<void>} */
    async refresh (userId) {
      await Promise.all([strava.refresh(userId), garmin.refresh(userId)])
    }
  }
}

/**
 * The scheduler of one provider: now, then every `intervalMinutes`, ONE walk over `users()` — each user's sync, one after the
 * other. Never two walks at once; a user's failure (or their credentials failing to load) is logged with their id and the next
 * user still runs; `stop()` clears the timer and ends a walk in progress before its next user. Never rejects, never keeps the
 * process alive.
 * @param {{ name: string, users: () => Promise<number[]>, syncFor: (userId: number) => Promise<{ runOnce: () => Promise<{ count: number }> } | null>,
 *   intervalMinutes: number, log?: Log, available?: () => boolean, describeError?: (err: unknown) => object }} options
 */
export function startProviderLoop ({ name, users, syncFor, intervalMinutes, log = console.log, available = () => true, describeError = (err) => ({ message: /** @type {Error} */ (err)?.message }) }) {
  let running = false
  let stopped = false
  /** @param {object} line */
  const say = (line) => { try { log(JSON.stringify(line)) } catch { /* the log itself failed: never an unhandled rejection */ } }

  async function tick () {
    if (running || stopped || !available()) return
    running = true
    try {
      /** @type {number[]} */
      let ids
      try {
        ids = await users()
      } catch (err) {
        say({ event: `${name}_sync_users_failed`, message: /** @type {Error} */ (err)?.message })
        return
      }
      for (const userId of ids) {
        if (stopped) break
        try {
          const sync = await syncFor(userId)
          if (!sync) continue
          const { count } = await sync.runOnce()
          say({ event: `${name}_sync`, user: userId, activities: count })
        } catch (err) {
          // a failed sync must never take the ingest endpoint down, nor the next user's pull
          let detail = {}
          try { detail = describeError(err) } catch { /* keep the line without a detail */ }
          say({ event: `${name}_sync_failed`, user: userId, ...detail })
        }
      }
    } finally {
      running = false
    }
  }

  const fire = () => { tick().catch(() => {}) }
  fire()
  const timer = setInterval(fire, intervalMinutes * 60_000)
  timer.unref?.()
  return { stop: () => { stopped = true; clearInterval(timer) }, tick }
}

/** The Strava scheduler (event names `strava_sync`, `strava_sync_failed`). @param {ReturnType<typeof createProviderSyncs>} syncs
 * @param {{ intervalMinutes: number, log?: Log }} options */
export function startStravaLoop (syncs, { intervalMinutes, log }) {
  return startProviderLoop({
    name: 'strava',
    users: () => syncs.strava.users(),
    syncFor: (userId) => syncs.strava.get(userId),
    intervalMinutes,
    ...(log ? { log } : {}),
    describeError: (err) => ({ message: /** @type {Error} */ (err).message, rateLimited: Boolean(/** @type {{ rateLimited?: boolean }} */ (err).rateLimited) })
  })
}

/** The Garmin scheduler (event names `garmin_sync`, `garmin_sync_failed`; a coarse code only). Off while the optional garmin tables are missing.
 * @param {ReturnType<typeof createProviderSyncs>} syncs @param {{ intervalMinutes: number, log?: Log }} options */
export function startGarminLoop (syncs, { intervalMinutes, log }) {
  return startProviderLoop({
    name: 'garmin',
    users: () => syncs.garmin.users(),
    syncFor: (userId) => syncs.garmin.get(userId),
    intervalMinutes,
    available: syncs.garminAvailable,
    ...(log ? { log } : {}),
    describeError: (err) => ({ code: classifyGarminError(/** @type {any} */ (err)) })
  })
}
