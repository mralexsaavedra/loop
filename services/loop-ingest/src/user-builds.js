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

/**
 * @typedef {{ base: { dataDir: string, filesDir: string | null, siteDir: string },
 *   userRoots: (base: { dataDir: string, filesDir?: string | null, siteDir: string }, userId: number) => { dataDir: string, filesDir: string | null, siteDir: string },
 *   userBuildDir: (buildDir: string, userId: number) => string, buildDirBase: string }} UserRootsConfig
 * @param {{ pool: import('./db.js').Queryable, defaultUserId: number, defaultStatus: ReturnType<typeof import('./status.js').createSyncStatus>,
 *   defaultTrigger: ReturnType<typeof import('./trigger.js').createSyncTrigger>, roots: UserRootsConfig | null,
 *   runCredentials: ReturnType<typeof import('./run-credentials.js').createRunCredentials>,
 *   spawnEnv?: NodeJS.ProcessEnv, port?: number, script?: string, log?: (line: string) => void,
 *   builderOptions?: Partial<Parameters<typeof createBuilder>[0]> }} options
 */
export function createUserBuilds ({ pool, defaultUserId, defaultStatus, defaultTrigger, roots, runCredentials, spawnEnv = process.env, port = 8088, script, log = console.log, builderOptions = {} }) {
  const statusFor = createStatusFor({
    pool,
    defaultUserId,
    defaultStatus,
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
    log
  })

  return { statusFor, triggerFor, builder, userEnv }
}
