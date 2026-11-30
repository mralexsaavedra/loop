/**
 * Deleting a user (`scripts/user.js delete`, docs/guides/several-people.md): every row of theirs, then their folders.
 * Never undoable; the operator dumps the database first.
 *
 *   createUserEraser(pool)   { count(userId), erase(userId) }: the rows. `erase` is ONE transaction over EVERY per-user table,
 *                            then the `app_user` row; any failure rolls everything back.
 *   removeUserFolders(roots, userId)   the user's `users/<id>/` folder under the data root, the files folder and the site
 *                            folder (lib/user-paths.mjs is the only place that knows those paths).
 *
 * The table coverage is IMPORT_TABLES (src/import-install.js), the one explicit list of every table with a `user_id` column,
 * guarded by an `information_schema` test: a later migration cannot be left behind. The list is in copy order (parents before
 * children), so the DELETEs run in REVERSE order (children first: strava_activity_hr before strava_activity, food_log before
 * food_product); the foreign keys to `app_user` have no cascade except the sessions, the machine tokens and the provider
 * credentials, so `app_user` goes last. `erase` also checks, inside its transaction, that no table with a `user_id` column is
 * missing from the list (a table added without being listed stops the delete before anything is removed).
 *
 * Every function takes the user id explicitly; the owner (user 1) is refused here too, not only by the script.
 */
import fs from 'node:fs'
import path from 'node:path'
import { assertUserId } from './tenancy.js'
import { IMPORT_TABLES } from './import-install.js'
import { userRoots, userIdOf, OWNER_USER_ID, USERS_DIR } from '../../../lib/user-paths.mjs'

/** @typedef {import('./db.js').Pool} Pool @typedef {{ table: string, rows: number }} TableRows */

/** @param {string} id */
const quote = (id) => `"${id.replace(/"/g, '""')}"`

/** The error `erase` throws for a table with `user_id` that the list does not mention. */
class UnlistedTable extends Error {}

/**
 * @param {Pick<Pool, 'query' | 'connect'>} pool
 * @param {{ table: string }[]} [tables] every per-user table in copy order (default IMPORT_TABLES; a test passes a shorter one)
 */
export function createUserEraser (pool, tables = IMPORT_TABLES) {
  return {
    /** Rows per table of the user (the dry run), in list order; zero rows included. @param {number} userId @returns {Promise<TableRows[]>} */
    async count (userId) {
      assertUserId(userId)
      /** @type {TableRows[]} */
      const out = []
      for (const { table } of tables) {
        const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${quote(table)} WHERE user_id = $1`, [userId])
        out.push({ table, rows: Number(rows[0].n) })
      }
      return out
    },

    /**
     * Deletes every row of the user and the user, in ONE transaction. The rows removed per table (list order), or null when
     * there is no such user. Throws (everything rolled back) on any failure, including a table missing from the list.
     * @param {number} userId @returns {Promise<TableRows[] | null>}
     */
    async erase (userId) {
      assertUserId(userId)
      if (userId === OWNER_USER_ID) throw new Error('the owner of the install (user 1) is never deleted')
      const client = await pool.connect()
      let failure
      try {
        await client.query('BEGIN')
        // the user row is locked first: a concurrent write of theirs waits, and a vanished user is a plain "no such user"
        const found = await client.query('SELECT id FROM app_user WHERE id = $1 FOR UPDATE', [userId])
        if (found.rows.length === 0) {
          await client.query('ROLLBACK')
          return null
        }
        const real = await client.query("SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'user_id' ORDER BY 1")
        const listed = new Set(tables.map((t) => t.table))
        const missing = real.rows.map((r) => String(r.table_name)).filter((n) => !listed.has(n))
        if (missing.length) throw new UnlistedTable(`table ${missing.join(', ')} has a user_id column but is not in IMPORT_TABLES: nothing was deleted`)
        /** @type {Map<string, number>} */
        const removed = new Map()
        for (const { table } of [...tables].reverse()) {
          const res = await client.query(`DELETE FROM ${quote(table)} WHERE user_id = $1`, [userId])
          removed.set(table, res.rowCount ?? 0)
        }
        const gone = await client.query('DELETE FROM app_user WHERE id = $1', [userId])
        if ((gone.rowCount ?? 0) !== 1) throw new Error('the user row could not be deleted: nothing was deleted')
        await client.query('COMMIT')
        return tables.map(({ table }) => ({ table, rows: removed.get(table) ?? 0 }))
      } catch (err) {
        failure = err
        // on a dead connection the ROLLBACK throws too: never let it hide the original error
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release(failure)
      }
    }
  }
}

/** @typedef {'data' | 'files' | 'site'} FolderKind */
/** @typedef {{ kind: FolderKind, path: string, status: 'removed' | 'absent' | 'failed' | 'refused', error?: string }} FolderResult */

/** @param {string} p @returns {Promise<fs.Stats | null>} */
async function lstatOrNull (p) {
  try {
    return await fs.promises.lstat(p)
  } catch (err) {
    if (/** @type {{ code?: string }} */ (err).code === 'ENOENT') return null
    throw err
  }
}

/** Throws unless every root is an absolute path. The caller checks this BEFORE the rows are deleted: a root that cannot be
 * used must stop the whole delete, not leave the folders behind with nothing pointing at them.
 * @param {{ dataDir: string, filesDir?: string | null, siteDir: string }} base */
export function assertRoots (base) {
  const bases = { data: base.dataDir, files: base.filesDir ?? (typeof base.dataDir === 'string' ? path.join(base.dataDir, 'files') : base.dataDir), site: base.siteDir }
  for (const [kind, root] of Object.entries(bases)) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error(`the ${kind} root must be an absolute path`)
  }
}

/**
 * Removes the user's folder under each of the three roots (data, files, site), in that order. Safety, all before a byte is removed:
 * the owner (user 1: the roots themselves) is refused; every root must be an absolute path; the folder is exactly
 * `<root>/users/<id>` (a path that is not strictly inside it is refused); `<root>/users` must really live inside the root (a
 * symlink out of it is refused and its target never touched); a symlink as the folder itself, or inside it, is removed as a
 * link and never followed. A folder that cannot be removed (the files folder is read-only in the default install) is reported,
 * never thrown: the caller prints its path.
 * @param {{ dataDir: string, filesDir?: string | null, siteDir: string }} base the install's roots (HC_DATA_DIR, HC_FILES_DIR, HC_SITE_DIR)
 * @param {number} userId
 * @param {{ rm?: typeof fs.promises.rm }} [o] `rm` is injectable for the tests
 * @returns {Promise<FolderResult[]>}
 */
export async function removeUserFolders (base, userId, { rm = fs.promises.rm } = {}) {
  const id = userIdOf(userId)
  if (id === OWNER_USER_ID) throw new Error('the owner of the install (user 1) keeps the roots themselves: their folders are never removed')
  assertRoots(base)
  const bases = { data: base.dataDir, files: base.filesDir ?? path.join(base.dataDir, 'files'), site: base.siteDir }
  const resolved = userRoots(base, id)
  /** @type {[FolderKind, string, string][]} */
  const plan = [['data', bases.data, resolved.dataDir], ['files', bases.files, /** @type {string} */ (resolved.filesDir)], ['site', bases.site, resolved.siteDir]]
  for (const [kind, root, target] of plan) {
    if (target !== path.join(root, USERS_DIR, String(id)) || path.relative(root, target) !== path.join(USERS_DIR, String(id))) {
      throw new Error(`the ${kind} folder of user ${id} is not strictly inside ${USERS_DIR}/${id}/ of its root: nothing was removed`)
    }
  }
  /** @type {FolderResult[]} */
  const results = []
  for (const [kind, root, target] of plan) {
    try {
      const st = await lstatOrNull(target)
      if (!st) { results.push({ kind, path: target, status: 'absent' }); continue }
      // `users` itself must live inside the root: a symlink there would turn `<root>/users/<id>` into somebody else's folder
      const parent = await fs.promises.realpath(path.dirname(target))
      if (parent !== path.join(await fs.promises.realpath(root), USERS_DIR)) {
        results.push({ kind, path: target, status: 'refused', error: `${path.join(root, USERS_DIR)} does not lead inside ${root}` })
        continue
      }
      // a link is removed as a link (rm never follows one, recursive or not); a real folder with everything in it
      await rm(target, st.isSymbolicLink() ? { force: true } : { recursive: true, force: true })
      results.push({ kind, path: target, status: 'removed' })
    } catch (err) {
      results.push({ kind, path: target, status: 'failed', error: /** @type {Error} */ (err).message })
    }
  }
  return results
}
