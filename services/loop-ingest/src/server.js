import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import os from 'node:os'
import { createBearerCheck } from './auth.js'
import { createRunCredentials, withRunCredential } from './run-credentials.js'
import { createBuildUsersStore } from './build-users-db.js'
import { createDueUsers } from './user-sync.js'
import { createUserBuilds } from './user-builds.js'
import { createMachineTokenStore } from './machine-token-db.js'
import { createTokenResolver, withMachineToken } from './machine-tokens.js'
import { createProviderCredentialStore } from './provider-credentials-db.js'
import { createProviderSyncs, startStravaLoop, startGarminLoop } from './provider-sync.js'
import { createExportHandler, createStravaExportHandler, createGarminExportHandler } from './export.js'
import { DEFAULT_GARMIN_SYNC_MINUTES } from './garmin-sync.js'
import { isGarminConfigured, garminKeyExpires } from './garmin.js'
import { createAthleteExportHandler } from './athlete.js'
import { createSyncStatus } from './status.js'
import { createTriggerWriter, createSyncTrigger, readTriggerSeq } from './trigger.js'
import { createSyncRoutes } from './sync-routes.js'
import { buildMode, readPublishedSeq, DEFAULT_SITE_DIR, DEFAULT_REFRESH_SCRIPT } from './builder.js'
import { createFoodStore } from './food-db.js'
import { createFoodRoutes } from './food.js'
import { createOffClient } from './off.js'
import { createJournalStore } from './journal-db.js'
import { createJournalRoutes } from './journal.js'
import { writeJson as send, parseAllowedHosts, containsNul } from './http.js'
import { createDocumentStore } from './documents-db.js'
import { moveIdentityToDocument } from './profile-db.js'
import { createDocumentRoutes } from './documents.js'
import { createFilesExportRoutes } from './files-export.js'
import { createActivityAnnotator, createStravaAnnotateRoutes } from './strava-annotate.js'
import { DEFAULT_USER_ID, machineUserId } from './tenancy.js'
import { createAuthStore } from './auth-db.js'
import { createAuthService } from './sessions.js'
import { createAuthRoutes } from './auth-routes.js'
import { createAdminRoutes } from './admin-routes.js'
import { createPasswordLinkStore } from './password-link-db.js'
import { createPasswordLinks } from './password-links.js'
import { createUserEraser } from './user-delete.js'
import { createSiteRoutes, createSiteMarker } from './site-routes.js'

/** @typedef {import('node:http').IncomingMessage} Req @typedef {import('node:http').ServerResponse} Res */
/** The environment (process.env, or a test's object). @typedef {Record<string, string | undefined>} Env */
/** @typedef {import('./db.js').Queryable} Queryable */

/**
 * Read the body with a hard ceiling. Health Auto Export can be told to batch
 * requests, so rejecting an oversized upload is preferable to buffering it. A
 * declared Content-Length over the cap is refused before reading; a streamed body
 * stops being buffered at the cap. Either way the caller answers 413 and only then
 * closes the socket (see the catch in createHandler), so the client gets a response.
 * @param {Req} req @param {number} limit @returns {Promise<Buffer>}
 */
function readBody (req, limit) {
  const tooLarge = () => Object.assign(new Error('payload too large'), { status: 413 })
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > limit) return Promise.reject(tooLarge())
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    let over = false

    req.on('data', (/** @type {Buffer} */ chunk) => {
      if (over) return
      size += chunk.length
      if (size > limit) {
        over = true
        chunks.length = 0
        reject(tooLarge())
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)) })
    req.on('error', reject)
  })
}

// containsNul lives in http.js (documents.js shares it); re-exported for the existing importers
export { containsNul }

/** The data root of the loop-server image (its HC_DATA_DIR) when HC_DATA_DIR is unset. */
export const DEFAULT_DATA_DIR = '/data'

/** The upload ceiling: MAX_BODY_BYTES, else 8 MB, the most loop-web forwards (its client_max_body_size 8m). */
export const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024
/** @param {Env} env */
export function maxBodyBytes (env) {
  return numericEnv(env, 'MAX_BODY_BYTES', { def: DEFAULT_MAX_BODY_BYTES, min: 1024, max: 1024 * 1024 * 1024, integer: true })
}

/**
 * A numeric environment variable. Unset or blank = `def`; otherwise a plain decimal number (no unit, no hex)
 * within [min, max] (and whole when `integer`), else an Error `invalid NAME=<value>: ...` that main() turns into
 * one startup_failed line: a typo ('8m', 'abc', 0) must stop the service, never silently disable a limit (NaN)
 * or spin a timer (a 0-minute interval).
 * @param {Env} env @param {string} name
 * @param {{ def: number, min: number, max: number, integer?: boolean }} range
 * @returns {number}
 */
export function numericEnv (env, name, { def, min, max, integer = false }) {
  const raw = env[name]
  if (raw === undefined || String(raw).trim() === '') return def
  const s = String(raw).trim()
  const n = /^[+]?(\d+(\.\d*)?|\.\d+)$/.test(s) ? Number(s) : NaN
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new Error(`invalid ${name}=${JSON.stringify(String(raw)).slice(0, 40)}: expected ${integer ? 'an integer' : 'a number'} from ${min} to ${max}`)
  }
  return n
}

/** The numeric settings main() reads (each through numericEnv; throws on the first invalid one). @param {Env} env */
export function envConfig (env) {
  return {
    port: numericEnv(env, 'PORT', { def: 8088, min: 1, max: 65_535, integer: true }),
    maxBodyBytes: maxBodyBytes(env),
    // at least a minute (Strava's rate limits), at most a week (setInterval overflows past ~24.8 days)
    stravaSyncMinutes: numericEnv(env, 'STRAVA_SYNC_MINUTES', { def: 30, min: 1, max: 10_080 })
  }
}

/** GARMIN_SYNC_MINUTES when it is valid, else the default (no throw). @param {Env} env */
function lenientMinutes (env) {
  try {
    return numericEnv(env, 'GARMIN_SYNC_MINUTES', { def: DEFAULT_GARMIN_SYNC_MINUTES, min: 1, max: 10_080 })
  } catch {
    return DEFAULT_GARMIN_SYNC_MINUTES
  }
}

/**
 * The optional Garmin source (garmin-sync.js): `enabled` with a non-blank GARMIN_API_KEY (the OWNER's key from the env; another
 * user's lives in the database, provider-sync.js); `syncMinutes` = GARMIN_SYNC_MINUTES (default 60, 1-10080, checked only when
 * enabled, so an install without the env key never fails on it); `keyExpires` = GARMIN_API_KEY_EXPIRES as YYYY-MM-DD, else null.
 * The key itself is not returned: only createGarminSync reads it. Throws on an invalid interval, like envConfig.
 * @param {Env} env
 */
export function garminConfig (env) {
  const enabled = isGarminConfigured(env)
  return {
    enabled,
    // without the env key the interval is still what the users' own keys are pulled at, but an invalid value never stops the service
    syncMinutes: enabled ? numericEnv(env, 'GARMIN_SYNC_MINUTES', { def: DEFAULT_GARMIN_SYNC_MINUTES, min: 1, max: 10_080 }) : lenientMinutes(env),
    keyExpires: enabled ? garminKeyExpires(env) : null
  }
}

/**
 * How the page gets rebuilt (builder.js): `mode` 'trigger' (HC_BUILD unset: write TRIGGER_DIR/refresh for the host)
 * or 'container' (HC_BUILD=container: run scripts/refresh.mjs in this container, publishing into `siteDir` =
 * HC_SITE_DIR, default /site, on POST /sync and every `refreshMinutes` = HC_REFRESH_MINUTES, default 60, 5-1440).
 * `dataDir` / `filesDir`: the data root the container-mode files export lists (files-export.js), as lib/paths.mjs
 * resolves it: HC_DATA_DIR (default /data, the image's), files/ = HC_FILES_DIR when set (else null = <dataDir>/files);
 * a relative value resolves against the repo root the image ships (/app).
 * Throws on an invalid value, like envConfig.
 * @param {Env} env
 */
export function buildConfig (env) {
  const mode = buildMode(env)
  const repoRoot = path.resolve(path.dirname(DEFAULT_REFRESH_SCRIPT), '..')
  const setting = (/** @type {string} */ name) => String(env[name] ?? '').trim()
  return {
    mode,
    siteDir: setting('HC_SITE_DIR') || DEFAULT_SITE_DIR,
    refreshMinutes: numericEnv(env, 'HC_REFRESH_MINUTES', { def: 60, min: 5, max: 1440 }),
    dataDir: path.resolve(repoRoot, setting('HC_DATA_DIR') || DEFAULT_DATA_DIR),
    filesDir: setting('HC_FILES_DIR') ? path.resolve(repoRoot, setting('HC_FILES_DIR')) : null
  }
}

/**
 * The request listener, with every dependency injected so the route table can be tested without
 * Postgres, Strava or the network (test/server.test.js). main() below wires the real ones.
 */
/** A route module: `handle(req, res, url)` answers and resolves true, or resolves false (the caller keeps routing).
 * @typedef {{ handle: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL) => Promise<boolean> }} RouteModule */
/** The default for an optional route module: handles nothing. @type {RouteModule} */
const NO_ROUTES = { handle: async () => false }

/** What POST /sync/strava | /sync/garmin runs: one user's sync. @typedef {{ runOnce: () => Promise<{ count: number }> }} Runnable */

/**
 * createHandler's dependencies (main() wires the real ones, tests fakes). The provider syncs are PER USER: `stravaFor(userId)` /
 * `garminFor(userId)` answer the sync of the user a request acts for (their own credentials), or null when that user has none
 * (409 "not configured"). `stravaSync` / `garminSync` (the single-user shape) are the OWNER's sync only: another user's
 * request never reaches them. `stravaEnabled` / `garminEnabled` (a boolean or a function asked per request) are what /healthz
 * says about the install's owner.
 * @typedef {{
 *   token?: string | null, checkBearer?: (req: Req) => boolean | Promise<boolean>, maxBodyBytes: number, pool: Queryable,
 *   ping: (pool: Queryable) => Promise<unknown>,
 *   insertRawPayload: (pool: Queryable, userId: number, record: import('./raw-payload-db.js').RawPayloadRecord) => Promise<{ id: string | number, received_at: unknown }>,
 *   syncStatus: { health: () => object }, stravaEnabled: boolean | (() => boolean),
 *   stravaSync?: Runnable | null, stravaFor?: (userId: number) => Promise<Runnable | null>,
 *   garminEnabled?: boolean | (() => boolean), garminSync?: Runnable | null, garminFor?: (userId: number) => Promise<Runnable | null>, garminAvailable?: () => boolean,
 *   handleGarminExport?: (req: Req, res: Res, url: URL) => Promise<void>,
 *   foodRoutes: RouteModule, journalRoutes?: RouteModule, documentRoutes?: RouteModule, filesExportRoutes?: RouteModule,
 *   stravaAnnotateRoutes?: RouteModule, authRoutes?: RouteModule, adminRoutes?: RouteModule, siteRoutes?: RouteModule,
 *   identify: (req: Req) => Promise<{ userId: number } | null>, isViewing?: (req: Req) => Promise<boolean>,
 *   syncRoutes: { handleSync: (req: Req, res: Res, userId: number) => unknown, handleStatus: (req: Req, res: Res, userId: number) => Promise<void> },
 *   handleExport: (req: Req, res: Res, url: URL) => Promise<void>, handleStravaExport: (req: Req, res: Res, url: URL) => Promise<void>,
 *   handleAthleteExport: (req: Req, res: Res) => Promise<void>
 * }} HandlerDeps
 */

/** @param {HandlerDeps} deps @returns {(req: Req, res: Res) => Promise<void>} */
export function createHandler ({
  token,
  // one checker for every bearer route, so its failure count covers them all (auth.js)
  checkBearer = createBearerCheck(token),
  maxBodyBytes,
  pool,
  ping,
  insertRawPayload,
  syncStatus,
  stravaEnabled,
  stravaSync = null,
  stravaFor = async (userId) => (userId === DEFAULT_USER_ID ? stravaSync : null),
  foodRoutes,
  journalRoutes = NO_ROUTES,
  documentRoutes = NO_ROUTES,
  // container mode only (files-export.js); outside it nothing handles /export/files, so it is the plain 404
  filesExportRoutes = NO_ROUTES,
  // POST /strava/activities/:id/annotate (strava-annotate.js); absent in tests that do not exercise it
  stravaAnnotateRoutes = NO_ROUTES,
  // POST /auth/login, /auth/logout, GET /auth/session (auth-routes.js)
  authRoutes = NO_ROUTES,
  // /admin/*: user management for a signed-in admin (admin-routes.js)
  adminRoutes = NO_ROUTES,
  // GET /site: which file of the site folder a request is served (site-routes.js); loop-web's nginx obeys its X-Accel-Redirect
  siteRoutes = NO_ROUTES,
  // who a PERSON's request acts for (sessions.js): an identity, or null = not signed in (401); every route a person
  // uses (/food, /journal, POST /sync, GET /sync/status) asks it; the bearer-token routes never do
  identify,
  // whether the request's session is viewing another user (the coach view): then it may only read
  isViewing = async () => false,
  syncRoutes,
  handleExport,
  handleStravaExport,
  handleAthleteExport,
  // the optional Garmin source (garmin-sync.js); absent = not configured
  garminEnabled = false,
  garminSync = null,
  garminFor = async (userId) => (userId === DEFAULT_USER_ID ? garminSync : null),
  garminAvailable = () => false,
  handleGarminExport = createGarminExportHandler({ pool, token: token ?? '', configured: false, available: () => false, checkBearer })
}) {
  /** @param {Req} req @param {Res} res @param {string} source */
  async function handleIngest (req, res, source) {
    if (!(await checkBearer(req))) {
      send(res, 401, { error: 'unauthorized' })
      return
    }

    const raw = await readBody(req, maxBodyBytes)
    if (raw.length === 0) {
      send(res, 400, { error: 'empty body' })
      return
    }

    let payload
    try {
      payload = JSON.parse(raw.toString('utf8'))
    } catch {
      send(res, 400, { error: 'body is not valid JSON' })
      return
    }
    // Valid JSON, but Postgres jsonb cannot store U+0000 ("unsupported Unicode escape sequence"): refuse it as
    // the client's error instead of a 500 the app would retry forever. Not stripped: raw_payload keeps what
    // was sent, byte for byte, or nothing.
    if (containsNul(payload)) {
      send(res, 400, { error: 'body contains a \\u0000 character, which cannot be stored', code: 'nul_character' })
      return
    }

    const saved = await insertRawPayload(pool, machineUserId(req), {
      source,
      automation: req.headers['automation-name'] ?? null,
      aggregation: req.headers['automation-aggregation'] ?? null,
      period: req.headers['automation-period'] ?? null,
      sessionId: req.headers['session-id'] ?? null,
      byteSize: raw.length,
      payload
    })

    // Log shape only — never payload contents.
    console.log(
      JSON.stringify({
        event: 'ingested',
        id: saved.id,
        source,
        bytes: raw.length,
        automation: req.headers['automation-name'] ?? null
      })
    )

    send(res, 202, { ok: true, id: String(saved.id), received_at: saved.received_at })
  }

  return async (req, res) => {
    // a server request always carries its url
    const url = new URL(/** @type {string} */ (req.url), 'http://localhost')

    try {
      if (req.method === 'GET' && url.pathname === '/healthz') {
        await ping(pool)
        // Still 200 when degraded: the container is alive and ingesting; the flag
        // says the Strava pull has not succeeded for 6 h (see status.js). `garmin` is there only when
        // Garmin is configured, so an install without it answers exactly as before.
        const on = (/** @type {boolean | (() => boolean)} */ flag) => (typeof flag === 'function' ? flag() : flag)
        send(res, 200, { ok: true, strava: on(stravaEnabled) ? 'enabled' : 'disabled', ...(on(garminEnabled) ? { garmin: 'enabled' } : {}), ...syncStatus.health() })
        return
      }

      if (await authRoutes.handle(req, res, url)) return
      // THE COACH VIEW IS READ-ONLY (sessions.js, sql/028): a session that is viewing another user writes nothing, whatever
      // the route (the login routes above are the exception: they end the view or the session). One place, before every
      // other route, so a route added later cannot forget it; identify() refuses the same request again as a backstop.
      if (req.method !== 'GET' && req.method !== 'HEAD' && await isViewing(req)) {
        req.resume()
        send(res, 403, { error: 'read_only' })
        return
      }
      if (await adminRoutes.handle(req, res, url)) return
      if (await siteRoutes.handle(req, res, url)) return
      if (await foodRoutes.handle(req, res, url)) return
      if (await journalRoutes.handle(req, res, url)) return
      if (await documentRoutes.handle(req, res, url)) return
      if (await filesExportRoutes.handle(req, res, url)) return
      if (await stravaAnnotateRoutes.handle(req, res, url)) return

      if (req.method === 'POST' && url.pathname === '/sync') {
        req.resume() // any body is ignored: drain it, never buffer it
        // the SESSION's user: their own sequence, coalescing and build (user-sync.js)
        const who = await identify(req)
        if (!who) {
          send(res, 401, { error: 'unauthenticated' }, { 'cache-control': 'no-store' })
          return
        }
        // handleSync is async (it loads another user's sequence first): its failure is a 500 here, never an unhandled rejection
        Promise.resolve(syncRoutes.handleSync(req, res, who.userId)).catch((err) => {
          console.error(JSON.stringify({ event: 'error', message: /** @type {Error} */ (err).message }))
          if (!res.headersSent) send(res, 500, { error: 'internal error' })
        })
        return
      }

      if (req.method === 'GET' && url.pathname === '/sync/status') {
        const who = await identify(req)
        if (!who) {
          send(res, 401, { error: 'unauthenticated' }, { 'cache-control': 'no-store' })
          return
        }
        await syncRoutes.handleStatus(req, res, who.userId)
        return
      }

      if (req.method === 'POST' && url.pathname === '/ingest/health-auto-export') {
        await handleIngest(req, res, 'health-auto-export')
        return
      }

      if (req.method === 'GET' && url.pathname === '/export/raw') {
        await handleExport(req, res, url)
        return
      }

      if (req.method === 'GET' && url.pathname === '/export/strava') {
        await handleStravaExport(req, res, url)
        return
      }

      if (req.method === 'GET' && url.pathname === '/export/garmin') {
        await handleGarminExport(req, res, url)
        return
      }

      if (req.method === 'GET' && url.pathname === '/export/athlete') {
        await handleAthleteExport(req, res)
        return
      }

      if (req.method === 'POST' && url.pathname === '/sync/strava') {
        if (!(await checkBearer(req))) {
          send(res, 401, { error: 'unauthorized' })
          return
        }
        // the token's user: their own Strava (their own credentials), or the existing "not configured" answer
        const sync = await stravaFor(machineUserId(req))
        if (!sync) {
          send(res, 409, { error: 'strava not configured' })
          return
        }
        const { count } = await sync.runOnce()
        send(res, 200, { ok: true, activities: count })
        return
      }

      if (req.method === 'POST' && url.pathname === '/sync/garmin') {
        if (!(await checkBearer(req))) {
          send(res, 401, { error: 'unauthorized' })
          return
        }
        const sync = await garminFor(machineUserId(req))
        if (!sync) {
          send(res, 409, { error: 'garmin not configured' })
          return
        }
        if (!garminAvailable()) {
          send(res, 503, { error: 'garmin_unavailable' })
          return
        }
        const { count } = await sync.runOnce()
        send(res, 200, { ok: true, activities: count })
        return
      }

      send(res, 404, { error: 'not found' })
    } catch (err) {
      // readBody's 413 carries a status; anything else is a 500
      const e = /** @type {Error & { status?: number }} */ (err)
      const status = e.status ?? 500
      if (status >= 500) console.error(JSON.stringify({ event: 'error', message: e.message }))
      if (res.headersSent) return
      if (status === 413) {
        // the response first, then drop the connection (the rest of the upload is never read)
        res.on('finish', () => req.destroy())
        send(res, 413, { error: 'payload too large' }, { connection: 'close' })
        return
      }
      send(res, status, { error: 'internal error' })
    }
  }
}

/**
 * The database connection from the environment. DATABASE_URL wins when set (a connection string: any special
 * character in its password must be percent-encoded). Otherwise DB_HOST (+ DB_PORT, default 5432) with the
 * same POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB the database container gets, passed to the driver as
 * separate fields, so a password with @ : / ? # % needs no encoding (docker-compose.yml does this). null when
 * neither is complete.
 * @param {Env} env
 */
export function databaseConfig (env) {
  if (env.DATABASE_URL) return { connectionString: env.DATABASE_URL }
  const { DB_HOST: host, POSTGRES_USER: user, POSTGRES_PASSWORD: password, POSTGRES_DB: database } = env
  if (!host || !user || !password || !database) return null
  return { host, port: numericEnv(env, 'DB_PORT', { def: 5432, min: 1, max: 65_535, integer: true }), user, password, database }
}

/** How long a SIGTERM waits for in-flight requests before closing them (below the compose stop_grace_period). */
export const SHUTDOWN_DEADLINE_MS = 10_000
const POOL_END_CAP_MS = 2_000

/**
 * The SIGTERM / SIGINT handler: stop the background loops, stop accepting (closing idle keep-alive
 * connections), let in-flight requests finish for up to `deadlineMs`, then close whatever is left, wait for
 * `flush` (the pending trigger write, capped by the caller), close the pool (capped at 2 s) and exit 0. A
 * second signal returns the same shutdown.
 * @param {{ server: Pick<http.Server, 'close' | 'closeIdleConnections' | 'closeAllConnections'>, pool: { end: () => Promise<unknown> },
 *   stop?: () => void, flush?: () => unknown, deadlineMs?: number, exit?: (code: number) => void, log?: (line: string) => void }} deps
 */
export function createShutdown ({ server, pool, stop = () => {}, flush = async () => {}, deadlineMs = SHUTDOWN_DEADLINE_MS, exit = (code) => process.exit(code), log = console.log }) {
  /** @type {Promise<void> | null} */
  let running = null
  const capped = (/** @type {unknown} */ promise, /** @type {number} */ ms) => {
    /** @type {NodeJS.Timeout | undefined} */
    let timer
    return Promise.race([Promise.resolve(promise).catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, ms) })]).finally(() => clearTimeout(timer))
  }
  return function shutdown () {
    if (running) return running
    log(JSON.stringify({ event: 'shutdown', deadlineMs }))
    running = (async () => {
      stop()
      const flushed = flush()
      const drained = new Promise((resolve) => server.close(() => resolve(true)))
      server.closeIdleConnections?.()
      /** @type {NodeJS.Timeout | undefined} */
      let timer
      const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(false), deadlineMs) })
      const clean = await Promise.race([drained, deadline])
      clearTimeout(timer)
      if (!clean) {
        log(JSON.stringify({ event: 'shutdown_deadline', deadlineMs }))
        server.closeAllConnections?.()
      }
      await Promise.resolve(flushed).catch(() => {})
      await capped(pool.end(), POOL_END_CAP_MS)
      exit(0)
    })()
    return running
  }
}

const INGEST_TOKEN = process.env.INGEST_TOKEN

async function main () {
  // a numeric variable that is set but invalid throws here: one startup_failed line, exit 1 (the catch below)
  const { port: PORT, maxBodyBytes: MAX_BODY_BYTES, stravaSyncMinutes } = envConfig(process.env)
  const build = buildConfig(process.env)
  const garmin = garminConfig(process.env)
  // container mode needs the repo's refresh script next to the service (the loop-server image); the plain
  // loop-ingest image does not ship it, so HC_BUILD=container there is a configuration error, not a failing build
  if (build.mode === 'container' && !fs.existsSync(DEFAULT_REFRESH_SCRIPT)) {
    throw new Error(`HC_BUILD=container needs ${DEFAULT_REFRESH_SCRIPT} (the loop-server image); this image only supports the trigger file`)
  }
  if (!INGEST_TOKEN || INGEST_TOKEN.length < 32) {
    console.error('INGEST_TOKEN missing or shorter than 32 characters')
    process.exit(1)
  }
  const database = databaseConfig(process.env)
  if (!database) {
    console.error('database settings missing: set DB_HOST, POSTGRES_USER, POSTGRES_PASSWORD and POSTGRES_DB (docker-compose.yml does), or DATABASE_URL')
    process.exit(1)
  }

  // loaded here, not at the top: db.js pulls in the pg driver, which the test run does not install
  const { createPool, migrate, insertRawPayload, ping } = await import('./db.js')
  const pool = createPool(database)
  // one bearer checker for every token route: its `unauthorized` log lines carry one running count. The env token is
  // user 1's; any other bearer token is a per-user machine token looked up by its hash (machine-tokens.js)
  // A refresh child of another user holds a short-lived run credential instead (run-credentials.js): checked in memory first.
  const runCredentials = createRunCredentials()
  const machineTokens = createMachineTokenStore(pool)
  const resolveMachineToken = createTokenResolver({ store: machineTokens })
  const checkBearer = createBearerCheck(INGEST_TOKEN, { resolveToken: resolveMachineToken, resolveRunToken: runCredentials.resolve })
  const handleExport = createExportHandler({ pool, token: INGEST_TOKEN, checkBearer })
  const handleStravaExport = createStravaExportHandler({ pool, token: INGEST_TOKEN, checkBearer })
  const handleAthleteExport = createAthleteExportHandler({ pool, token: INGEST_TOKEN, checkBearer })

  // The providers are PER USER (provider-sync.js, docs/lan-services.md -> Strava and Garmin per user): a user's own row in
  // provider_credential wins; the env values (STRAVA_CLIENT_ID / _CLIENT_SECRET / _REFRESH_TOKEN, GARMIN_API_KEY) are the OWNER's
  // only, so an install with env values alone behaves as before and nobody else ever uses them. Both are optional: without them the
  // service still ingests Apple Health. The sync objects are built lazily from the credentials as they are right now.
  // POST /sync writes TRIGGER_DIR/refresh (see below); its sequence number seeds
  // the status so the sequence never goes backwards even if the DB row is lost.
  // In container mode there is no trigger file: the last publish's processedSeq (HC_SITE_DIR/status.json) seeds it.
  const TRIGGER_DIR = process.env.TRIGGER_DIR ?? '/trigger'
  const container = build.mode === 'container'
  const fileSeq = () => (container ? readPublishedSeq(build.siteDir) : readTriggerSeq(TRIGGER_DIR))
  // Garmin has its own optional tables (015): until 015_garmin.sql ran (or if it failed) the loop stays off and its routes answer 503.
  let garminReady = false
  const providerCredentials = createProviderCredentialStore(pool)
  const providers = createProviderSyncs({
    pool,
    store: providerCredentials,
    env: process.env,
    ownerId: DEFAULT_USER_ID,
    // read when a user's sync is built, after the composition below (builds is declared further down)
    statusFor: (userId) => builds.statusFor(userId),
    garminAvailable: () => garminReady
  })
  // Single-user composition: the background work (the freshness bookkeeping, the start-up repair) acts for DEFAULT_USER_ID
  // (tenancy.js); the sync schedulers walk every user that has credentials; the routes a person uses ask identify(req), the
  // bearer-token routes machineUserId(req).
  const syncStatus = createSyncStatus({
    pool,
    userId: DEFAULT_USER_ID,
    stravaConfigured: providers.strava.known(DEFAULT_USER_ID),
    garminConfigured: garmin.enabled,
    garminKeyExpires: garmin.keyExpires,
    providers: () => providers.providersOf(DEFAULT_USER_ID),
    readTriggerSeq: fileSeq
  })
  /** @type {ReturnType<typeof startStravaLoop> | null} */
  let stravaLoop = null
  /** @type {ReturnType<typeof startGarminLoop> | null} */
  let garminLoop = null
  // The Garmin export is per token user (export.js lists that user's rows: none for a user without Garmin = 200 []). While the
  // optional garmin tables are missing it answers as before: 503 when the owner has Garmin, else 200 [] (an install without it).
  const garminExport = createGarminExportHandler({ pool, token: INGEST_TOKEN, configured: true, available: () => garminReady, checkBearer })
  const garminExportOff = createGarminExportHandler({ pool, token: INGEST_TOKEN, configured: false, available: () => false, checkBearer })
  /** @type {(req: Req, res: Res, url: URL) => Promise<void>} */
  const handleGarminExport = (req, res, url) => (garminReady || providers.garmin.known(DEFAULT_USER_ID) ? garminExport : garminExportOff)(req, res, url)

  // LOOP's own login (sessions.js, auth-routes.js, docs/lan-services.md -> Security). While no user has a password the
  // install stays in open single-user mode (every person route acts as user 1, as before login existed); as soon as
  // one has, a session is required. One line at start-up says which mode this is (see start()). A request carrying a
  // run credential (a refresh child's reads of /food and /journal) is that run's user (run-credentials.js).
  const authStore = createAuthStore(pool)
  const auth = createAuthService({ store: authStore })
  // who a person-route request is: a run credential (the refresh child), else a machine token (a coach clone acting for its
  // user), else the browser's session. The env token is NOT an identity here once a password exists.
  const identify = withRunCredential(withMachineToken((/** @type {Req} */ req) => auth.identify(req), resolveMachineToken), runCredentials)
  // one-time links to set a password: an admin issues one (admin-routes.js), its holder uses it once (POST /auth/password)
  const passwordLinks = createPasswordLinks({ store: createPasswordLinkStore(pool), onPasswordSet: () => auth.passwordChanged() })
  const authRoutes = createAuthRoutes({ auth, links: passwordLinks, allowedHosts: parseAllowedHosts(process.env.FOOD_ALLOWED_HOSTS) })

  // PER-USER DISK (container mode; lib/user-paths.mjs is the one path rule, loaded here because the plain loop-ingest image
  // does not ship lib/): user 1's data root, files folder and site dir are the configured ones, every other user's sit
  // under users/<id>/ in each of them.
  const baseRoots = { dataDir: build.dataDir, filesDir: build.filesDir, siteDir: build.siteDir }
  const { userRoots, userBuildDir } = container ? await import('../../../lib/user-paths.mjs') : { userRoots: null, userBuildDir: null }
  // the page build's output folder default, as scripts/refresh.mjs resolves it when HC_BUILD_DIR is unset
  const buildDirBase = path.resolve(String(process.env.HC_BUILD_DIR ?? '').trim() || path.join(os.tmpdir(), 'loop-build', 'personal'))
  const roots = userRoots ? { base: baseRoots, userRoots, userBuildDir, buildDirBase } : null
  // user management from the page: the same stores and rules as scripts/user.js (user-admin.js), for a signed-in admin only
  const adminRoutes = createAdminRoutes({
    auth,
    store: authStore,
    tokens: machineTokens,
    links: passwordLinks,
    credentials: providerCredentials,
    // looks again at that user's credentials, so a connection made or removed from the page holds for the next sync at once
    providerStatus: async (userId) => {
      const [strava, garminNow] = await Promise.all([providers.strava.refresh(userId), providers.garmin.describe(userId)])
      return { strava, garmin: garminNow.configured, garminExpires: garminNow.keyExpires }
    },
    eraser: createUserEraser(pool),
    roots: baseRoots,
    allowedHosts: parseAllowedHosts(process.env.FOOD_ALLOWED_HOSTS)
  })

  // On-demand refresh, sequence protocol: POST /sync assigns a sequence number,
  // kicks the (shared, never overlapping) Strava pull unless one succeeded in the
  // last 5 min, then atomically writes `seq` to TRIGGER_DIR/refresh, which the
  // host watches with a systemd path unit to rebuild the plan page. Repeated
  // clicks coalesce (never 429); a click inside the 60 s window after a finished
  // write gets a deferred seq, written when the window closes, so a Shortcut
  // payload that lands right after a rebuild still gets published.
  // Unauthenticated; see sync-routes.js.
  // Container mode (HC_BUILD=container, builder.js): the writer runs the in-container build for the seq instead,
  // one child at a time, clicks during a build coalescing onto one follow-up run; a failed build is reported as
  // lastTriggerError 'build'. The same seq protocol, coalescing and deferral apply (createSyncTrigger is unchanged).
  // Per user (user-builds.js): every user has their own status, trigger, sequence, queue entry and child; the owner's
  // child is the one it always was, another user's gets their own roots and a run credential. The default user's
  // is the live syncStatus above (the Strava / Garmin loops run for it).
  const syncTrigger = createSyncTrigger({
    ...providers.triggerOptions(DEFAULT_USER_ID),
    writeTrigger: container ? (seq) => builds.builder?.writeTrigger(seq) ?? Promise.resolve() : createTriggerWriter({ dir: TRIGGER_DIR }),
    status: syncStatus
  })
  const builds = createUserBuilds({
    pool,
    defaultUserId: DEFAULT_USER_ID,
    defaultStatus: syncStatus,
    defaultTrigger: syncTrigger,
    roots,
    runCredentials,
    spawnEnv: process.env,
    port: PORT,
    providersFor: (userId) => () => providers.providersOf(userId),
    triggerProvidersFor: (userId) => providers.triggerOptions(userId),
    refreshProviders: (userId) => providers.refresh(userId)
  })
  const { builder, statusFor, triggerFor } = builds
  const syncRoutes = createSyncRoutes({ status: syncStatus, statusFor, trigger: syncTrigger, triggerFor })
  // Which file of the site folder a request is served (site-routes.js): loop-web's nginx proxies the page, status.json and the
  // manuals here and obeys the answer. It asks the SESSION's identity only (never the run-credential-aware identify); a user whose
  // page is not there yet gets their own build requested (none in the host's trigger-file mode: there is no per-user build there).
  const siteRoutes = createSiteRoutes({
    identify: (req) => auth.identify(req),
    siteDir: build.siteDir,
    requestBuild: (userId) => { void builds.requestBuild(userId) },
    allowedHosts: parseAllowedHosts(process.env.FOOD_ALLOWED_HOSTS) })
  // the open-mode marker (nginx's fail-closed fallback) is kept only where this service owns the site folder: the container build
  /** @type {ReturnType<typeof createSiteMarker> | null} */
  const siteMarker = container ? createSiteMarker({ siteDir: build.siteDir, isOpen: () => auth.isOpen() }) : null
  /** @type {{ stop: () => void } | null} */
  let siteMarkerTimer = null

  // Food log (docs/nutrition-food-log.md): products, recipes, the daily log and a server-side Open Food Facts
  // lookup under /food/*. Unauthenticated and LAN-only like /sync (a static page cannot hold a
  // secret). A Host allowlist (DNS rebinding), an Origin check on writes and the required X-HC-Food
  // header + JSON content type (a CORS preflight this server never approves) keep other websites out;
  // see food.js. A public proxy must never forward /food/*.
  // FOOD_ALLOWED_HOSTS: extra host names (besides IP literals, localhost, loop-ingest, host.docker.internal) the
  // page may be reached by; mirrors loop-web's PLAN_WEB_EXTRA_HOSTS. Empty by default.
  let foodReady = false // set once 006_food.sql ran; until then (or if it failed) /food/* answers 503
  let settingsReady = false // 007_settings.sql, its own group: only /food/settings depends on it
  let profileReady = false // 011_profile.sql + 012_documents.sql (the identity's profile document): only /food/profile depends on it
  const foodRoutes = createFoodRoutes({
    store: createFoodStore(pool),
    off: createOffClient(),
    available: () => foodReady,
    settingsAvailable: () => settingsReady,
    profileAvailable: () => profileReady,
    identify,
    allowedHosts: parseAllowedHosts(process.env.FOOD_ALLOWED_HOSTS)
  })
  // Behaviour journal (Q7) under /journal/*: same LAN-only layers as the food routes (its own
  // X-HC-Journal header), its own optional migration group (010_journal.sql) -> 503 until it ran.
  let journalReady = false
  const journalRoutes = createJournalRoutes({
    store: createJournalStore(pool),
    available: () => journalReady,
    identify,
    allowedHosts: parseAllowedHosts(process.env.FOOD_ALLOWED_HOSTS)
  })

  // The owner's plan, training program and profile (sql/012_documents.sql) under /documents/:kind: bearer
  // token only, like /export/* (the coach and the server's own build are the clients, never the page), so
  // loop-web's nginx never proxies them. Its own optional group -> 503 until 012 ran. See documents.js.
  let documentsReady = false
  const documentRoutes = createDocumentRoutes({
    store: createDocumentStore(pool),
    available: () => documentsReady,
    checkBearer
  })

  // The processed data a coach clone mirrors (files-export.js): GET /export/files + /export/file, bearer token only,
  // container mode only (the server owns the data root there); loop-web's nginx never proxies them.
  // Per user: the token user's own data root, files folder and site status (files-export.js rootsFor).
  const filesExportRoutes = createFilesExportRoutes({
    available: () => container,
    dataDir: build.dataDir,
    filesDir: build.filesDir,
    siteDir: build.siteDir,
    rootsFor: userRoots ? (userId) => userRoots(baseRoots, userId) : null,
    checkBearer
  })

  const server = http.createServer(createHandler({
    token: INGEST_TOKEN,
    checkBearer,
    maxBodyBytes: MAX_BODY_BYTES,
    pool,
    ping,
    insertRawPayload,
    syncStatus,
    stravaEnabled: () => providers.strava.known(DEFAULT_USER_ID),
    stravaFor: (userId) => providers.strava.get(userId),
    foodRoutes,
    journalRoutes,
    documentRoutes,
    filesExportRoutes,
    // the token's user's own annotator: their Strava credentials (the sync's token provider) and their activity rows
    stravaAnnotateRoutes: createStravaAnnotateRoutes({
      checkBearer,
      annotateFor: async (userId) => {
        const sync = await providers.strava.get(userId)
        return sync ? createActivityAnnotator({ getAccessToken: sync.getAccessToken, pool, userId }) : null
      }
    }),
    syncRoutes,
    identify,
    isViewing: (req) => auth.isViewing(req),
    authRoutes,
    adminRoutes,
    siteRoutes,
    handleExport,
    handleStravaExport,
    handleAthleteExport,
    garminEnabled: () => providers.garmin.known(DEFAULT_USER_ID),
    garminFor: (userId) => providers.garmin.get(userId),
    garminAvailable: () => garminReady,
    handleGarminExport
  }))

  async function start () {
    // a failing optional migration is logged (<group>_migration_failed) and only disables its routes:
    // the food tables -> /food/* (but /food/settings), the settings table -> /food/settings
    const optional = await migrate(pool)
    foodReady = optional.food === true
    settingsReady = optional.settings === true
    journalReady = optional.journal === true
    documentsReady = optional.documents === true
    garminReady = optional.garmin === true
    // the onboarding needs both of its tables: app_profile (011) and the profile document (012) that holds the
    // identity; an onboarding row from before that layout moves its identity there first (profile-db.js)
    if (optional.profile === true && documentsReady) {
      try {
        await moveIdentityToDocument(pool, DEFAULT_USER_ID)
        profileReady = true
      } catch (err) {
        console.error(JSON.stringify({ event: 'profile_identity_move_failed', message: /** @type {Error} */ (err).message }))
      }
    }
    // which mode the login is in (a failing check is not fatal here: every person route fails closed on its own)
    try {
      const open = await auth.isOpen()
      console.log(JSON.stringify(open
        ? { event: 'auth_mode', mode: 'open', message: 'running in open single-user mode: no user has a password, so /food, /journal and /sync act for user 1 without a login; set a password with scripts/user.js to require one' }
        : { event: 'auth_mode', mode: 'login_required' }))
    } catch (err) {
      console.error(JSON.stringify({ event: 'auth_mode_check_failed', message: /** @type {Error} */ (err).message }))
    }
    // the marker is decided BEFORE the first request: a stale one left by a crash is removed here, then kept in step (every 2 s)
    if (siteMarker) {
      await siteMarker.sync()
      siteMarkerTimer = siteMarker.start({ intervalMs: 2000 })
    }
    await syncStatus.load() // never throws: a failed load is retried on the next status read
    // A seq handed out but never written (crash before the write) leaves the DB
    // ahead of the trigger file: write it once, shortly after boot, so the host
    // rebuild processes it and a waiting client completes.
    // Container mode needs no recovery: the boot build (builder.startTimer, after listen) publishes the current seq.
    if (!builder) {
      syncTrigger.recover({
        fileSeq: await fileSeq(),
        lastWrittenAt: syncStatus.lastTriggerAtMs()
      })
    }
    // ONE scheduler per provider, over every user that has credentials (never two pulls of one provider at once)
    stravaLoop = startStravaLoop(providers, { intervalMinutes: stravaSyncMinutes })
    if (garminReady) garminLoop = startGarminLoop(providers, { intervalMinutes: garmin.syncMinutes })
    server.listen(PORT, () => {
      console.log(JSON.stringify({ event: 'listening', port: PORT, strava: providers.strava.known(DEFAULT_USER_ID), garmin: providers.garmin.known(DEFAULT_USER_ID), build: build.mode }))
      // after listen: the build's syncs call back into this service
      // the owner (as before) and every other user in use (build-users-db.js); in open single-user mode only the owner
      builder?.startTimer({
        intervalMs: build.refreshMinutes * 60_000,
        // the owner first, from memory: a database lookup that fails or hangs never stops the owner's periodic build
        currentSeq: () => statusFor(DEFAULT_USER_ID).currentSeq(),
        dueUsers: createDueUsers({
          ownerId: DEFAULT_USER_ID,
          statusFor,
          isOpen: () => auth.isOpen(),
          listActive: () => createBuildUsersStore(pool).listActive({ ownerId: DEFAULT_USER_ID })
        })
      })
    })
  }

  // Graceful stop (docker compose stop / restart sends SIGTERM): stop the Strava loop, stop accepting, let
  // in-flight requests finish for up to SHUTDOWN_DEADLINE_MS, close the pool, exit. Meanwhile a pending
  // deferred seq is written and an in-flight run may finish; if it outlives flush's own 2 s budget, flush
  // writes the persisted seq directly (no Strava pull). Hard-capped at 3 s: a stuck write must not block
  // shutdown (boot recovery and the hourly refresh are the fallbacks).
  const shutdown = createShutdown({
    server,
    pool,
    stop: () => { stravaLoop?.stop(); garminLoop?.stop(); builder?.stop(); siteMarkerTimer?.stop() },
    flush: () => Promise.race([triggerFor.flushAll(), new Promise((resolve) => setTimeout(resolve, 3_000).unref())])
  })
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, shutdown)

  start().catch((err) => {
    console.error(JSON.stringify({ event: 'startup_failed', message: err.message }))
    process.exit(1)
  })
}

// Only when run as the entry point (node src/server.js): importing the module (tests) has no side
// effects — no env checks, no pg driver, no pool, no listener.
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(JSON.stringify({ event: 'startup_failed', message: err.message }))
    process.exit(1)
  })
}
