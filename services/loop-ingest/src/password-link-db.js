/**
 * The persistence of the one-time password links (sql/027). Only SQL lives here; password-links.js decides what a link
 * is. A link is stored by the SHA-256 of its token (a Buffer, 32 bytes): the token never reaches the database, and no
 * function here logs or returns a hash.
 */
import { assertUserId } from './tenancy.js'

/** @typedef {import('./db.js').Queryable} Queryable */

/** @param {Queryable} pool */
export function createPasswordLinkStore (pool) {
  return {
    /** Stores the user's link, replacing the one they had (one statement: there is never a moment with two).
     * A missing user is the foreign-key error (23503). @param {{ userId: number, tokenHash: Buffer, now: Date, expiresAt: Date }} link */
    async replace ({ userId, tokenHash, now, expiresAt }) {
      await pool.query(
        `INSERT INTO password_link (user_id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at`,
        [assertUserId(userId), tokenHash, now, expiresAt]
      )
    },

    /** Whether a link with this hash is live at `now` (a cheap check BEFORE any password hashing). @param {Buffer} tokenHash @param {Date} now @returns {Promise<boolean>} */
    async isLive (tokenHash, now) {
      const { rows } = await pool.query('SELECT 1 FROM password_link WHERE token_hash = $1 AND expires_at > $2', [tokenHash, now])
      return rows.length === 1
    },

    /**
     * Uses the link: in ONE statement it deletes the live link, sets its user's password hash and ends every session of
     * that user. All or nothing, and a link is used at most once (two requests with the same link: one gets the user,
     * the other null). Null also for an unknown or expired link.
     * @param {Buffer} tokenHash @param {Date} now @param {string} passwordHash @returns {Promise<{ userId: number, username: string } | null>}
     */
    async redeem (tokenHash, now, passwordHash) {
      const { rows } = await pool.query(
        `WITH l AS (DELETE FROM password_link WHERE token_hash = $1 AND expires_at > $2 RETURNING user_id),
              u AS (UPDATE app_user SET password_hash = $3 WHERE id IN (SELECT user_id FROM l) RETURNING id, username),
              d AS (DELETE FROM app_session WHERE user_id IN (SELECT id FROM u))
         SELECT id, username FROM u`,
        [tokenHash, now, passwordHash]
      )
      return rows[0] ? { userId: Number(rows[0].id), username: rows[0].username } : null
    },

    /** Deletes every link past its end; the number deleted. @param {Date} now @returns {Promise<number>} */
    async deleteExpired (now) {
      const { rowCount } = await pool.query('DELETE FROM password_link WHERE expires_at <= $1', [now])
      return rowCount ?? 0
    }
  }
}

/** @typedef {ReturnType<typeof createPasswordLinkStore>} PasswordLinkStore */
