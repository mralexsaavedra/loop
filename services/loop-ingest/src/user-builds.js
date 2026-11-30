/**
 * The per-user page build, composed (server.js calls it once; test/multi-user-build.test.js composes the same pieces):
 * every user's freshness status (status.js createStatusFor), sync trigger (user-sync.js createTriggerFor) and, in container
 * mode, the one serialised builder (builder.js) whose child is, for each user, the refresh script pointed at THAT user's
 * data root, files folder, site dir and build dir (lib/user-paths.mjs) with a run credential (run-credentials.js) that
 * acts for that user only. User 1's child is the one it always was, with a run credential of user 1 instead of the env token (the env token is no identity on the person routes once a password exists).
 *
 * `roots` is { base: { dataDir, filesDir, siteDir }, userRoots, userBuildDir, buildDirBase } (lib/user-paths.mjs is loaded
 * by the caller: the plain loop-ingest image does not ship lib/); null outside container mode (the host's trigger file:
 * one rebuild for the whole install, so another user's Sync is refused 409 and nothing else changes).
 */
import { createBuilder, createRefreshSpawner, readPublishedSeq } from './builder.js'
import { createStatusFor } from './status.js'
import { createTriggerFor } from './user-sync.js'

/** Whether a user row still exists (the builder asks before a queued build and after one). @param {import('./db.js').Queryable} pool
 * @returns {(userId: number) => Promise<boolean>} */
export function userExistsIn (pool) {
  return async (userId) => (await pool.query('SELECT 1 FROM app_user WHERE id = $1', [userId])).rows.length > 0
}

/**
 * @typedef {{ base: { dataDir: string, filesDir: string | null, siteDir: string },
 *   userRoots: (base: { dataDir: string, filesDir?: string | null, siteDir: string }, userId: number) => { dataDir: string, filesDir: string | null, siteDir: string },
 *   userBuildDir: (buildDir: string, userId: number) => string, buildDirBase: string }} UserRootsConfig
 * @param {{ pool: import('./db.js').Queryable, defaultUserId: number, defaultStatus: ReturnType<typeof import('./status.js').createSyncStatus>,
 *   defaultTrigger: ReturnType<typeof import('./trigger.js').createSyncTrigger>, roots: UserRootsConfig | null,
 *   runCredentials: ReturnType<typeof import('./run-credentials.js').createRunCredentials>,
 *   spawnEnv?: NodeJS.ProcessEnv, port?: number, script?: string, log?: (line: string) => void,
 *   builderOptions?: Partial<Parameters<typeof createBuilder>[0]>,
 *   userExists?: (userId: number) => Promise<boolean>,
 *   providersFor?: Parameters<typeof createStatusFor>[0]['providersFor'],
 *   triggerProvidersFor?: Parameters<typeof createTriggerFor>[0]['providersFor'],
 *   refreshProviders?: Parameters<typeof createTriggerFor>[0]['refreshProviders'] }} options
 * The three provider options (provider-sync.js) make each user's status and Sync theirs: `providersFor` = which providers they have
 * (their status), `triggerProvidersFor` = the pulls their POST /sync starts, `refreshProviders` = look at their credentials again
 * before their click is answered. Without them another user has no provider.
 */
export function createUserBuilds ({ pool, defaultUserId, defaultStatus, defaultTrigger, roots, runCredentials, spawnEnv = process.env, port = 8088, script, log = console.log, builderOptions = {}, userExists = undefined, providersFor = null, triggerProvidersFor = null, refreshProviders = null }) {
  const statusFor = createStatusFor({
    pool,
    defaultUserId,
    defaultStatus,
    providersFor,
    readTriggerSeqFor: roots ? (userId) => () => readPublishedSeq(roots.userRoots(roots.base, userId).siteDir) : null,
    log
  })

  /** The variables that point a user's child at THEIR folders; null for the default user (the child it always was).
   * @param {number} userId @returns {Record<string, string> | null} */
  const userEnv = (userId) => {
    if (!roots || userId === defaultUserId) return null
    const r = roots.userRoots(roots.base, userId)
    return { HC_DATA_DIR: r.dataDir, HC_FILES_DIR: /** @type {string} */ (r.filesDir), HC_SITE_DIR: r.siteDir, HC_BUILD_DIR: roots.userBuildDir(roots.buildDirBase, userId) }
  }

  const builder = roots
    ? createBuilder({
      spawnRefresh: createRefreshSpawner({ env: { ...spawnEnv, HC_SITE_DIR: roots.base.siteDir }, port, userEnv, credentials: runCredentials, ownerId: defaultUserId, log, ...(script ? { script } : {}) }),
      onFailure: (seq, userId) => statusFor(userId ?? defaultUserId).recordTriggerError(seq, 'build'),
      ownerId: defaultUserId,
      // a user deleted by scripts/user.js while their build waited or ran: not built, and nothing of theirs left behind
      userExists: userExists ?? userExistsIn(pool),
      onUserGone: async (userId) => {
        // loaded here: the plain loop-ingest image has no lib/ (only the container mode, which has roots, reaches this)
        const { removeUserFolders } = await import('./user-delete.js')
        const results = await removeUserFolders(roots.base, userId)
        log(JSON.stringify({ event: 'build_user_folders_removed', user: userId, folders: results.map((r) => `${r.kind}:${r.status}`) }))
      },
      log,
      ...builderOptions
    })
    : null

  const triggerFor = createTriggerFor({
    defaultUserId,
    defaultTrigger,
    statusFor,
    writeTriggerFor: (userId) => (builder ? builder.writeTriggerFor(userId) : async () => {}),
    perUser: roots !== null,
    providersFor: triggerProvidersFor,
    refreshProviders,
    log
  })

  /**
   * Asks for one user's page build outside a sync (site-routes.js: a signed-in user whose page does not exist yet). The user's
   * status is loaded FIRST: a status nobody has read yet says sequence 0, and a page published as "processed 0" would look
   * behind its own data until the next build. A status that cannot be loaded is logged and the build still runs. Never rejects.
   * A no-op where there is no per-user build.
   * @param {number} userId @returns {Promise<void>} */
  const requestBuild = async (userId) => {
    if (!builder) return
    const status = statusFor(userId)
    // callers fire and forget (server.js): nothing here may reject, or one bad log line would end the process
    /** @param {string} event @param {unknown} err */
    const say = (event, err) => { try { log(JSON.stringify({ event, user: userId, message: /** @type {Error} */ (err).message })) } catch { /* the log itself failed */ } }
    try { await status.load() } catch (err) { say('build_status_load_failed', err) }
    try { builder.request(status.currentSeq(), userId) } catch (err) { say('build_request_failed', err) }
  }

  return { statusFor, triggerFor, builder, userEnv, requestBuild }
}
