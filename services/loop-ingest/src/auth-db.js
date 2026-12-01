/**
 * The login's persistence (sql/016 app_user + sql/023: app_user.password_hash and app_session). Only SQL lives here;
 * sessions.js decides what a login, a session and open mode are. Every function that acts on one user takes that
 * user's id explicitly (assertUserId). A session is stored by the SHA-256 of its token (a Buffer, 32 bytes): the
 * token itself never reaches the database, and no function here logs or returns a hash.
 */
import { assertUserId } from './tenancy.js'

/** @typedef {import('./db.js').Queryable} Queryable */

/** @param {Queryable} pool */
export function createAuthStore (pool) {
  return {
    /** The user's id, or null when the name is taken (usernames are already folded by the caller).
     * @param {string} username @returns {Promise<{ id: number } | null>} */
    async addUser (username) {
      const { rows } = await pool.query('INSERT INTO app_user (username) VALUES ($1) ON CONFLICT (username) DO NOTHING RETURNING id', [username])
      return rows[0] ? { id: Number(rows[0].id) } : null
    },

    /** @param {string} username @returns {Promise<{ id: number, username: string, passwordHash: string | null, admin: boolean, sharing: boolean } | null>} */
    async findUserByUsername (username) {
      const { rows } = await pool.query('SELECT id, username, password_hash, is_admin, share_with_coach FROM app_user WHERE username = $1', [username])
      return rows[0] ? { id: Number(rows[0].id), username: rows[0].username, passwordHash: rows[0].password_hash, admin: rows[0].is_admin === true, sharing: rows[0].share_with_coach === true } : null
    },

    /** Makes the user an admin, or stops them being one. `last` when they are the only admin (an install always keeps one:
     * the admins are locked while they are counted, so two removals cannot both win), `missing` when there is no such user.
     * @param {number} userId @param {boolean} admin @returns {Promise<'ok' | 'last' | 'missing'>} */
    async setAdmin (userId, admin) {
      const id = assertUserId(userId)
      if (admin) {
        const { rowCount } = await pool.query('UPDATE app_user SET is_admin = true WHERE id = $1', [id])
        return (rowCount ?? 0) === 1 ? 'ok' : 'missing'
      }
      const { rows } = await pool.query('SELECT is_admin FROM app_user WHERE id = $1', [id])
      if (!rows[0]) return 'missing'
      if (rows[0].is_admin !== true) return 'ok'
      // with the role goes any coach view their sessions had (sql/028): it ENDS here, it does not come back with the role
      const { rows: changed } = await pool.query(
        `WITH u AS (UPDATE app_user SET is_admin = false
                     WHERE id = $1 AND (SELECT count(*) FROM (SELECT id FROM app_user WHERE is_admin FOR UPDATE) admins) > 1
                     RETURNING id),
              v AS (UPDATE app_session SET viewing_user_id = NULL WHERE user_id IN (SELECT id FROM u) AND viewing_user_id IS NOT NULL)
         SELECT id FROM u`,
        [id]
      )
      if (changed.length === 1) return 'ok'
      // nothing changed: either the last admin, or somebody else removed this one meanwhile (then it is done)
      const after = await pool.query('SELECT is_admin FROM app_user WHERE id = $1', [id])
      if (!after.rows[0]) return 'missing'
      return after.rows[0].is_admin === true ? 'last' : 'ok'
    },

    /** The user's consent to be viewed by an admin (the coach view). false when there is no such user.
     * @param {number} userId @param {boolean} sharing @returns {Promise<boolean>} */
    async setSharing (userId, sharing) {
      // consent taken back ENDS every view of this user (sql/028), in the same statement: sharing again later starts nothing
      const { rows } = await pool.query(
        `WITH u AS (UPDATE app_user SET share_with_coach = $2 WHERE id = $1 RETURNING id),
              v AS (UPDATE app_session SET viewing_user_id = NULL WHERE NOT $2 AND viewing_user_id IN (SELECT id FROM u))
         SELECT id FROM u`,
        [assertUserId(userId), sharing === true]
      )
      return rows.length === 1
    },

    /** Changes ONLY the username of the user (sessions, tokens, credentials and data are keyed by the id, so nothing else moves).
     * `taken` when another user has the name (the UNIQUE index decides, so two renames cannot both win), `missing` when there is no such user.
     * @param {number} userId @param {string} username already folded by the caller @returns {Promise<'ok' | 'taken' | 'missing'>} */
    async renameUser (userId, username) {
      try {
        const { rowCount } = await pool.query('UPDATE app_user SET username = $2 WHERE id = $1', [assertUserId(userId), username])
        return (rowCount ?? 0) === 1 ? 'ok' : 'missing'
      } catch (err) {
        if (/** @type {{ code?: string }} */ (err).code === '23505') return 'taken'
        throw err
      }
    },

    /** Whether any user can sign in (open mode is the opposite). @returns {Promise<boolean>} */
    async anyPassword () {
      const { rows } = await pool.query('SELECT EXISTS (SELECT 1 FROM app_user WHERE password_hash IS NOT NULL) AS any')
      return rows[0].any === true
    },

    /** Sets the user's password hash and deletes every session of that user, in one statement (all or nothing).
     * false when there is no such user. @param {number} userId @param {string} passwordHash @returns {Promise<boolean>} */
    async setPassword (userId, passwordHash) {
      const { rows } = await pool.query(
        `WITH u AS (UPDATE app_user SET password_hash = $2 WHERE id = $1 RETURNING id),
              d AS (DELETE FROM app_session WHERE user_id IN (SELECT id FROM u))
         SELECT id FROM u`,
        [assertUserId(userId), passwordHash]
      )
      return rows.length === 1
    },

    /** Usernames, whether a password is set, role, sharing, creation date: never a hash.
     * @returns {Promise<{ id: number, username: string, hasPassword: boolean, admin: boolean, sharing: boolean, createdAt: Date }[]>} */
    async listUsers () {
      const { rows } = await pool.query('SELECT id, username, password_hash IS NOT NULL AS has_password, is_admin, share_with_coach, created_at FROM app_user ORDER BY id')
      return rows.map((r) => ({ id: Number(r.id), username: r.username, hasPassword: r.has_password === true, admin: r.is_admin === true, sharing: r.share_with_coach === true, createdAt: r.created_at }))
    },

    /** @param {{ tokenHash: Buffer, userId: number, now: Date, expiresAt: Date }} session */
    async insertSession ({ tokenHash, userId, now, expiresAt }) {
      await pool.query(
        'INSERT INTO app_session (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES ($1, $2, $3, $3, $4)',
        [tokenHash, assertUserId(userId), now, expiresAt]
      )
    },

    /** The live session (not expired at `now`) and its user, or null. @param {Buffer} tokenHash @param {Date} now
     * `viewing`: the user this session views (sql/028), ONLY while the session's user is an admin, the viewed user shares and
     * is somebody else: the three conditions are in the join, so a change of any of them holds at this very read (and
     * setSharing / setAdmin also clear the column, so a view that ended does not come back when the condition does).
     * @returns {Promise<{ userId: number, username: string, admin: boolean, sharing: boolean, lastSeenAt: Date, viewing: { userId: number, username: string } | null } | null>} */
    async findSession (tokenHash, now) {
      const { rows } = await pool.query(
        `SELECT s.user_id, u.username, u.is_admin, u.share_with_coach, s.last_seen_at, v.id AS viewing_id, v.username AS viewing_username
           FROM app_session s JOIN app_user u ON u.id = s.user_id
           LEFT JOIN app_user v ON v.id = s.viewing_user_id AND v.share_with_coach AND u.is_admin AND v.id <> u.id
          WHERE s.token_hash = $1 AND s.expires_at > $2`,
        [tokenHash, now]
      )
      const r = rows[0]
      if (!r) return null
      return {
        userId: Number(r.user_id), username: r.username, admin: r.is_admin === true, sharing: r.share_with_coach === true, lastSeenAt: r.last_seen_at,
        viewing: r.viewing_id == null ? null : { userId: Number(r.viewing_id), username: r.viewing_username }
      }
    },

    /** Sets (or, with null, clears) the user a live session views. The CALLER has checked the rules (sessions.js); the read
     * above checks them again every time. false when there is no such live session. @param {Buffer} tokenHash @param {number | null} userId @param {Date} now */
    async setViewing (tokenHash, userId, now) {
      const { rowCount } = await pool.query('UPDATE app_session SET viewing_user_id = $2 WHERE token_hash = $1 AND expires_at > $3', [tokenHash, userId == null ? null : assertUserId(userId), now])
      return (rowCount ?? 0) === 1
    },

    /** @param {Buffer} tokenHash @param {Date} now */
    async touchSession (tokenHash, now) {
      await pool.query('UPDATE app_session SET last_seen_at = $2 WHERE token_hash = $1', [tokenHash, now])
    },

    /** @param {Buffer} tokenHash @returns {Promise<boolean>} */
    async deleteSession (tokenHash) {
      const { rowCount } = await pool.query('DELETE FROM app_session WHERE token_hash = $1', [tokenHash])
      return (rowCount ?? 0) > 0
    },

    /** Deletes every session past its end; the number deleted. @param {Date} now @returns {Promise<number>} */
    async deleteExpired (now) {
      const { rowCount } = await pool.query('DELETE FROM app_session WHERE expires_at <= $1', [now])
      return rowCount ?? 0
    }
  }
}

/** @typedef {ReturnType<typeof createAuthStore>} AuthStore */
