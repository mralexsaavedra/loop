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

    /** @param {string} username @returns {Promise<{ id: number, username: string, passwordHash: string | null } | null>} */
    async findUserByUsername (username) {
      const { rows } = await pool.query('SELECT id, username, password_hash FROM app_user WHERE username = $1', [username])
      return rows[0] ? { id: Number(rows[0].id), username: rows[0].username, passwordHash: rows[0].password_hash } : null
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

    /** Usernames, whether a password is set, creation date: never a hash. @returns {Promise<{ id: number, username: string, hasPassword: boolean, createdAt: Date }[]>} */
    async listUsers () {
      const { rows } = await pool.query('SELECT id, username, password_hash IS NOT NULL AS has_password, created_at FROM app_user ORDER BY id')
      return rows.map((r) => ({ id: Number(r.id), username: r.username, hasPassword: r.has_password === true, createdAt: r.created_at }))
    },

    /** @param {{ tokenHash: Buffer, userId: number, now: Date, expiresAt: Date }} session */
    async insertSession ({ tokenHash, userId, now, expiresAt }) {
      await pool.query(
        'INSERT INTO app_session (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES ($1, $2, $3, $3, $4)',
        [tokenHash, assertUserId(userId), now, expiresAt]
      )
    },

    /** The live session (not expired at `now`) and its user, or null. @param {Buffer} tokenHash @param {Date} now
     * @returns {Promise<{ userId: number, username: string, lastSeenAt: Date } | null>} */
    async findSession (tokenHash, now) {
      const { rows } = await pool.query(
        `SELECT s.user_id, u.username, s.last_seen_at
           FROM app_session s JOIN app_user u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.expires_at > $2`,
        [tokenHash, now]
      )
      return rows[0] ? { userId: Number(rows[0].user_id), username: rows[0].username, lastSeenAt: rows[0].last_seen_at } : null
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
