/**
 * Which users the periodic page build covers (builder.js startTimer `dueUsers`, composed in server.js). Only SQL lives
 * here. The rule (docs/lan-services.md -> Per-user data roots and the page build): the owner is always built (the
 * caller adds them, as before multi-user); every OTHER user is built on the timer only while they are IN USE, so a user
 * nobody has signed in as, whose token nothing has used, never costs an hourly build forever:
 *   - a session that has not expired and was seen within the last `days` days (ACTIVE_DAYS), or
 *   - a machine token that is not revoked and was used within the last `days` days.
 * A user outside that is built when they ask (POST /sync); a user returning after a long break gets a page at their
 * first Sync, and from their next sign-in on the timer covers them again.
 */
import { assertUserId } from './tenancy.js'

/** @typedef {import('./db.js').Queryable} Queryable */

/** How long a session or token use keeps a user in the periodic build. */
export const ACTIVE_DAYS = 30

/** @param {Queryable} pool */
export function createBuildUsersStore (pool) {
  return {
    /**
     * The ids of the users other than `ownerId` in use at `now` (see the header), ascending.
     * @param {{ ownerId: number, now?: Date, days?: number }} options @returns {Promise<number[]>}
     */
    async listActive ({ ownerId, now = new Date(), days = ACTIVE_DAYS }) {
      assertUserId(ownerId)
      const since = new Date(now.getTime() - days * 86_400_000)
      const { rows } = await pool.query(
        `SELECT u.id FROM app_user u
          WHERE u.id <> $1
            AND (EXISTS (SELECT 1 FROM app_session s WHERE s.user_id = u.id AND s.expires_at > $2 AND s.last_seen_at >= $3)
              OR EXISTS (SELECT 1 FROM machine_token t WHERE t.user_id = u.id AND t.revoked_at IS NULL AND t.last_used_at >= $3))
          ORDER BY u.id`,
        [ownerId, now, since]
      )
      return rows.map((r) => Number(r.id))
    }
  }
}
