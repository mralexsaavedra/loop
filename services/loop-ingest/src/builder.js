/**
 * Container mode (HC_BUILD=container, the loop-server image): the page is built INSIDE this container instead of
 * on the host. The sync trigger's writer (trigger.js createSyncTrigger) becomes "run the builder for seq N": a child
 * process `node scripts/refresh.mjs --seq N --wait-lock` (the repo's refresh, which syncs from this service over
 * INGEST_URL, builds the page and publishes it with status.json into HC_SITE_DIR). Default (HC_BUILD unset) is the
 * host mode: the trigger file a systemd path unit watches (createTriggerWriter), unchanged.
 *
 * Runs are serialized: one child at a time. A request while a child runs is queued, and requests meanwhile coalesce
 * onto the HIGHEST seq (one follow-up run publishes all of them), so a click during a build is never lost and
 * never runs twice. The writer resolves as soon as the run is started or queued (the sequence protocol's
 * "trigger written"): the build itself takes minutes, and a click after that point must get a new seq, because the
 * running build may already have synced. A child that exits non-zero (or cannot start) is reported through
 * `onFailure(seq)` (status.recordTriggerError(seq, 'build')); the child's own status.json carries the precise
 * code (build / sanity / lock) for the page.
 *
 * The hourly timer (HC_REFRESH_MINUTES, default 60) replaces the host's cron line: one run shortly after boot (the
 * site volume may be empty, and a seq handed out before a crash gets published), then every interval, each for the
 * current seq (no new sequence number, like cron).
 *
 * PER USER (docs/lan-services.md -> Per-user data roots and the page build): every request names a user, and each
 * user has their own build: their own queue entry (their requests coalesce on THEIR highest seq), their own child
 * (the refresh script with that user's data root, files folder, site dir and build dir, and a run credential that
 * acts for that user only, see createRefreshSpawner) and their own failure report (`onFailure(seq, userId)`). The
 * page build has install-wide locks (.astro/build.lock) and one shared CPU, so builds stay SERIALISED across users:
 * one child at a time, whoever it is for. The waiting users form a first-come queue (a Map keeps its insertion order,
 * and a user who asks again while queued keeps their place), so nobody starves: a user clicking all day waits behind
 * everyone who asked before them, and a failed or crashed build only reports for its own user, then the next one
 * starts. A child is bounded by refresh.mjs's own step timeouts, so one slow build delays the others by at most that.
 * A call without a user (the single-user shape, `request(seq)`) is the one user of a single-user install.
 */
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const BUILD_MODES = Object.freeze(['trigger', 'container'])
// the repo root the loop-server image ships: services/loop-ingest/src -> ../../..
export const DEFAULT_REFRESH_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'refresh.mjs')
export const DEFAULT_SITE_DIR = '/site'
export const BOOT_BUILD_DELAY_MS = 5_000
const KILL_GRACE_MS = 10_000
/** The periodic build's lookup of the users in use (the database) is given up after this long: the owner's build never waits on it. */
export const LOOKUP_TIMEOUT_MS = 30_000

/** How a refresh child ended: its exit code (null when it could not start or was killed) and signal.
 * @typedef {{ code: number | null, signal: NodeJS.Signals | null }} Exit */
/** One started run: the child (null when spawning threw) and its end.
 * @typedef {{ child: import('node:child_process').ChildProcess | null, exited: Promise<Exit> }} Spawned */

/** HC_BUILD: unset / blank = 'trigger' (the host's trigger file), 'container' = build in this container; anything
 * else throws (main() turns it into one startup_failed line). */
/** @param {NodeJS.ProcessEnv} env @returns {string} */
export function buildMode (env) {
  const raw = String(env.HC_BUILD ?? '').trim()
  if (raw === '') return 'trigger'
  if (BUILD_MODES.includes(raw)) return raw
  throw new Error(`invalid HC_BUILD=${JSON.stringify(raw).slice(0, 40)}: expected container (or unset for the host trigger file)`)
}

/** The processedSeq of the last publish in <siteDir>/status.json, or 0 (seeds the sequence like the trigger file). */
/** @param {string} siteDir @returns {Promise<number>} */
export async function readPublishedSeq (siteDir) {
  try {
    const n = JSON.parse(await readFile(path.join(siteDir, 'status.json'), 'utf8')).processedSeq
    return Number.isSafeInteger(n) && n >= 0 ? n : 0
  } catch {
    return 0
  }
}

// The refresh child's environment is an ALLOWLIST of what scripts/refresh.mjs, the syncs it runs and the page build
// read (lib/paths.mjs, scripts/lib/sync-common.mjs, scripts/build-web.mjs): the data service's own secrets
// (POSTGRES_PASSWORD, STRAVA_CLIENT_SECRET / STRAVA_REFRESH_TOKEN, DB_*) never reach it; the syncs talk to this
// service over INGEST_URL with INGEST_TOKEN only.
export const CHILD_ENV_NAMES = Object.freeze(['PATH', 'HOME', 'USER', 'TZ', 'LANG', 'LANGUAGE', 'TMPDIR', 'INGEST_URL', 'INGEST_TOKEN', 'ASTRO_TELEMETRY_DISABLED', 'LOCALE', 'DATA_MODE', 'SHORTCUT_AUTOMATION'])
export const CHILD_ENV_PREFIXES = Object.freeze(['HC_', 'NODE_', 'LC_'])

/** The allowlisted part of `env` (CHILD_ENV_NAMES, CHILD_ENV_PREFIXES). */
/** @param {NodeJS.ProcessEnv} env @returns {Record<string, string>} */
export function childEnvOf (env) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (CHILD_ENV_NAMES.includes(k) || CHILD_ENV_PREFIXES.some((p) => k.startsWith(p)))) out[k] = v
  }
  return out
}

/**
 * The real child: `node <script> --seq N --wait-lock` from the repo root, its output in this service's log, with the
 * allowlisted environment (childEnvOf). INGEST_URL defaults to this service on loopback (the syncs inside the child
 * call back into it). Returns { child, exited } where `exited` resolves to { code, signal } (code null when it could
 * not start).
 *
 * Without a credential store (`credentials`), `spawnRefresh(seq)` and `spawnRefresh(seq, userId)` with no `userEnv` are
 * the single-user child: the env token and the environment above, exactly as before. With a credential store EVERY
 * child holds a run credential (`credentials.issue(userId)`, run-credentials.js) as its INGEST_TOKEN instead of the env
 * token: it acts for that user only, is read-only (the refresh pass only reads), is never written anywhere, and is
 * revoked when the child ends (exit, error or failed start). The owner's child too (`ownerId`: the user a call that names
 * none is for): once a password exists the env token is no identity on the person routes (/food, /journal), a run
 * credential is, and in open mode it resolves to the same user 1, so the owner's child reads what it always did.
 * With `userEnv(userId)` returning a map, that user's child also gets those variables on top (HC_DATA_DIR, HC_FILES_DIR,
 * HC_SITE_DIR, HC_BUILD_DIR: lib/user-paths.mjs); `userEnv` returning null (user 1) keeps the plain environment. A user
 * with per-user roots but no credential store is refused (it would otherwise run on the env token, user 1's).
 * @param {{ script?: string, env?: NodeJS.ProcessEnv, port?: number, nodePath?: string, log?: (line: string) => void,
 *   userEnv?: ((userId: number) => Record<string, string> | null) | null, ownerId?: number,
 *   credentials?: { issue: (userId: number) => { token: string, revoke: () => void } } | null }} options
 * @returns {(seq: number, userId?: number) => Spawned}
 */
export function createRefreshSpawner ({ script = DEFAULT_REFRESH_SCRIPT, env = process.env, port = 8088, nodePath = process.execPath, log = console.log, userEnv = null, credentials = null, ownerId }) {
  const childEnv = { ...childEnvOf(env), INGEST_URL: env.INGEST_URL || `http://127.0.0.1:${port}` }
  return function spawnRefresh (seq, userId) {
    const forUser = userId ?? ownerId
    const extra = forUser !== undefined && userEnv ? userEnv(forUser) : null
    /** @type {NodeJS.ProcessEnv} */
    let runEnv = childEnv
    let revoke = () => {}
    if (extra && !credentials) throw new Error('a per-user build needs a run credential store')
    if (credentials && forUser !== undefined) {
      const run = credentials.issue(forUser)
      revoke = run.revoke
      runEnv = { ...childEnv, ...(extra ?? {}), INGEST_TOKEN: run.token }
    }
    /** @type {import('node:child_process').ChildProcess} */
    let child
    try {
      child = spawn(nodePath, [script, '--seq', String(seq), '--wait-lock'], {
        cwd: path.resolve(path.dirname(script), '..'),
        env: runEnv,
        stdio: ['ignore', 'inherit', 'inherit']
      })
    } catch (err) {
      revoke()
      throw err
    }
    /** @type {Promise<Exit>} */
    const exited = new Promise((resolve) => {
      child.once('error', (err) => {
        revoke()
        log(JSON.stringify({ event: 'build_spawn_failed', seq, ...(userId !== undefined && userId !== ownerId ? { user: userId } : {}), code: /** @type {NodeJS.ErrnoException} */ (err).code ?? null, message: err.message }))
        resolve({ code: null, signal: null })
      })
      child.once('exit', (code, signal) => { revoke(); resolve({ code, signal }) })
    })
    return { child, exited }
  }
}

/**
 * The serialized builder. `spawnRefresh(seq, userId)` -> { child, exited } (injected by the tests); `onFailure(seq, userId)`
 * is awaited for a non-zero exit. Returns { request, writeTrigger, writeTriggerFor, startTimer, idle, stop }.
 * `ownerId`: the install's first user, whose log lines carry no `user` field (a single-user install logs exactly what it
 * always did); every other user's lines name theirs.
 * `userExists(userId)` / `onUserGone(userId)`: a user other than the owner can be deleted by another process (scripts/user.js
 * delete) while their build waits or runs. A queued build of a user who no longer exists is not started, and after a build
 * (or instead of a skipped one) `onUserGone` removes what it left; a failing lookup means "still there".
 * @param {{ spawnRefresh: (seq: number, userId?: number) => Spawned, onFailure?: (seq: number, userId?: number) => Promise<void>, ownerId?: number, log?: (line: string) => void,
 *   userExists?: (userId: number) => Promise<boolean>, onUserGone?: (userId: number) => Promise<void>,
 *   setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout, clearTimer?: (t: NodeJS.Timeout) => void,
 *   setRepeat?: (fn: () => void, ms: number) => NodeJS.Timeout, clearRepeat?: (t: NodeJS.Timeout) => void }} options
 */
export function createBuilder ({ spawnRefresh, onFailure = async (/** @type {number} */ _seq, /** @type {number | undefined} */ _userId) => {}, ownerId = undefined, userExists = undefined, onUserGone = undefined, log = console.log, setTimer = setTimeout, clearTimer = clearTimeout, setRepeat = setInterval, clearRepeat = clearInterval }) {
  /** @type {{ userId: number | undefined, seq: number, child: Spawned['child'], done: Promise<void> } | null} */
  let running = null // { userId, seq, child, done }: ONE child at a time, whoever it is for
  /** The waiting users, first come first served: each user's highest requested seq (a Map keeps insertion order, and
   * setting an existing key keeps its place). @type {Map<number | undefined, number>} */
  const queued = new Map()
  let stopped = false
  /** True while the builder asks whether the next queued user still exists: nothing else may start meanwhile. */
  let draining = false
  /** @type {(() => void)[]} */
  let timers = []
  /** @type {(() => void)[]} */
  const waiters = []

  /** The `user` field of a log line: only for a request that named a user other than the owner. @param {number | undefined} userId */
  const who = (userId) => (userId !== undefined && userId !== ownerId ? { user: userId } : {})

  function settleIdle () {
    if (running || draining || queued.size > 0) return
    while (waiters.length) /** @type {() => void} */ (waiters.shift())()
  }

  /**
   * Whether a user OTHER than the owner was deleted (scripts/user.js delete, another process) while their build waited or
   * ran. Without `userExists`, for the owner, and when the lookup fails, the answer is "still there": a build is never
   * skipped and nothing is ever removed on a doubt.
   * @param {number | undefined} userId @returns {Promise<boolean>} */
  async function isGone (userId) {
    if (!userExists || userId === undefined || userId === ownerId) return false
    try {
      return !(await userExists(userId))
    } catch (err) {
      log(JSON.stringify({ event: 'build_user_lookup_failed', user: userId, message: /** @type {Error} */ (err).message }))
      return false
    }
  }
  /** Removes what a build left for a user who no longer exists (`onUserGone`); logged, never thrown. @param {number} userId */
  async function cleanGone (userId) {
    if (!onUserGone) return
    try { await onUserGone(userId) } catch (err) { log(JSON.stringify({ event: 'build_user_cleanup_failed', user: userId, message: /** @type {Error} */ (err).message })) }
  }
  /** The next queued build whose user still exists; a deleted user's is dropped (and their leftovers cleaned). */
  async function advance () {
    for (;;) {
      const next = stopped ? undefined : queued.entries().next().value
      if (!next) { queued.clear(); return }
      queued.delete(next[0])
      const gone = await isGone(next[0])
      // a shutdown that began during the lookup: nothing starts and nothing is removed
      if (stopped) { queued.clear(); return }
      if (gone) {
        log(JSON.stringify({ event: 'build_skipped_user_gone', seq: next[1], user: next[0] }))
        await cleanGone(/** @type {number} */ (next[0]))
        continue
      }
      start(next[1], next[0])
      return
    }
  }

  /** @param {number} seq @param {number | undefined} userId */
  function start (seq, userId) {
    /** @type {Spawned} */
    let spawned
    try {
      spawned = spawnRefresh(seq, userId)
    } catch (err) {
      log(JSON.stringify({ event: 'build_spawn_failed', seq, ...who(userId), code: /** @type {NodeJS.ErrnoException} */ (err).code ?? null, message: /** @type {Error} */ (err).message }))
      spawned = { child: null, exited: Promise.resolve({ code: null, signal: null }) }
    }
    log(JSON.stringify({ event: 'build_started', seq, ...who(userId) }))
    const done = spawned.exited.then(async ({ code, signal }) => {
      if (code === 0) {
        log(JSON.stringify({ event: 'build_finished', seq, ...who(userId) }))
      } else {
        log(JSON.stringify({ event: 'build_failed', seq, ...who(userId), exitCode: code, signal: signal ?? null }))
        try { await onFailure(seq, userId) } catch (err) { log(JSON.stringify({ event: 'build_status_failed', message: /** @type {Error} */ (err).message })) }
      }
      // deleted while their build ran: what it wrote must not stay (still "running", so nothing else starts meanwhile)
      if (!stopped && await isGone(userId) && !stopped) {
        log(JSON.stringify({ event: 'build_user_gone', seq, user: userId }))
        await cleanGone(/** @type {number} */ (userId))
      }
    }).finally(() => {
      running = null
      if (userExists) {
        draining = true
        void advance().catch((err) => { log(JSON.stringify({ event: 'build_queue_failed', message: /** @type {Error} */ (err)?.message })) }).finally(() => { draining = false; settleIdle() })
        return
      }
      const next = stopped ? undefined : queued.entries().next().value
      if (next) {
        queued.delete(next[0])
        start(next[1], next[0])
      } else {
        queued.clear()
        settleIdle()
      }
    })
    running = { userId, seq, child: spawned.child, done }
  }

  /** @param {number} seq @param {number} [userId] */
  function request (seq, userId) {
    if (stopped) return
    // ONE key for the owner: a click (no user named) and the timer (the owner's id) are the same queue entry, so they coalesce
    if (userId === undefined) userId = ownerId
    if (running || draining) {
      const next = Math.max(queued.get(userId) ?? 0, seq)
      queued.set(userId, next)
      log(JSON.stringify({ event: 'build_queued', seq: next, ...who(userId), running: running ? running.seq : null }))
      return
    }
    start(seq, userId)
  }

  return {
    request,

    /** The createSyncTrigger writer: starts or queues the run, resolves at once. */
    /** @param {number} seq */
    async writeTrigger (seq) { request(seq) },

    /** The createSyncTrigger writer of one user's trigger. @param {number} userId @returns {(seq: number) => Promise<void>} */
    writeTriggerFor (userId) {
      return async (seq) => { request(seq, userId) }
    },

    /**
     * One run `bootDelayMs` after the call, then one every `intervalMs`. Single-user: each for `currentSeq()`.
     * Per user: `dueUsers()` answers who is due ([{ userId, seq }], at each user's current seq) on every tick.
     * With `currentSeq` AND `dueUsers` the owner's build is requested FIRST on every tick, independent of the lookup, and
     * `dueUsers`' answer for the owner is ignored: a lookup that fails, or hangs, never stops the owner's periodic build. A
     * lookup that does not settle within `lookupTimeoutMs` is logged (`build_users_timeout`) and given up (its late answer is
     * dropped), which releases the next tick; a lookup that fails is logged and the next tick tries again; a tick that arrives
     * while the previous lookup still runs is skipped.
     * @param {{ intervalMs: number, currentSeq?: () => number, dueUsers?: () => Promise<{ userId: number, seq: number }[]>, bootDelayMs?: number,
     *   lookupTimeoutMs?: number }} options */
    startTimer ({ intervalMs, currentSeq, dueUsers, bootDelayMs = BOOT_BUILD_DELAY_MS, lookupTimeoutMs = LOOKUP_TIMEOUT_MS }) {
      let ticking = false
      const tick = () => {
        if (!dueUsers) {
          if (currentSeq) request(currentSeq())
          return
        }
        if (currentSeq) request(currentSeq(), ownerId)
        if (ticking) return
        ticking = true
        let settled = false
        /** @param {() => void} fn */
        const once = (fn) => { if (settled) return; settled = true; clearTimer(deadline); ticking = false; fn() }
        const deadline = setTimer(() => {
          once(() => log(JSON.stringify({ event: 'build_users_timeout', timeoutMs: lookupTimeoutMs })))
        }, lookupTimeoutMs)
        deadline.unref?.()
        /** @type {Promise<{ userId: number, seq: number }[]>} */
        let lookup
        try { lookup = Promise.resolve(dueUsers()) } catch (err) { lookup = Promise.reject(err) }
        lookup.then((due) => {
          once(() => {
            for (const { userId, seq } of due) if (!(currentSeq && userId === ownerId)) request(seq, userId)
          })
        }, (err) => {
          once(() => log(JSON.stringify({ event: 'build_users_failed', message: /** @type {Error} */ (err).message })))
        }).catch((err) => {
          // a throwing request or log must not become an unhandled rejection (`once` already released the next tick); say it if the log still works
          try { log(JSON.stringify({ event: 'build_users_tick_failed', message: /** @type {Error} */ (err)?.message })) } catch { /* the log itself failed */ }
        })
      }
      const boot = setTimer(tick, bootDelayMs)
      const repeat = setRepeat(tick, intervalMs)
      boot.unref?.()
      repeat.unref?.()
      timers = [() => clearTimer(boot), () => clearRepeat(repeat)]
    },

    /** Resolves once no child runs and nothing is queued. */
    idle () {
      if (!running && !draining && queued.size === 0) return Promise.resolve()
      return new Promise((/** @type {(value?: void) => void} */ resolve) => waiters.push(resolve))
    },

    /** Shutdown: no new runs, timers cleared, a running child asked to stop (SIGTERM, then SIGKILL). The refresh
     * publishes atomically, so a killed run leaves the last good page; the next boot run publishes the seq. */
    stop () {
      stopped = true
      queued.clear()
      for (const clear of timers) clear()
      timers = []
      const child = running?.child
      if (child && child.exitCode == null && child.signalCode == null) {
        child.kill('SIGTERM')
        const killer = setTimer(() => child.kill('SIGKILL'), KILL_GRACE_MS)
        killer.unref?.()
      }
    }
  }
}
