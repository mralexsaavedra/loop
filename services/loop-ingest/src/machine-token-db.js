/**
 * The machine tokens' persistence (sql/024_machine_token.sql). Only SQL lives here; machine-tokens.js decides what a
 * token is and how a request resolves. A token is stored by the SHA-256 of its text (a Buffer, 32 bytes): the token
 * itself never reaches the database, and no function here logs or returns a hash. Every function that acts on one
 * user takes that user's id explicitly (assertUserId).
 */
import { assertUserId } from './tenancy.js'

/** @typedef {import('./db.js').Queryable} Queryable */

/** @param {Queryable} pool */
export function createMachineTokenStore (pool) {
  return {
    /** Stores a new token (its hash) for the user; the id. A missing user is the foreign-key error (23503).
     * @param {{ userId: number, tokenHash: Buffer, label: string }} token @returns {Promise<{ id: number }>} */
    async add ({ userId, tokenHash, label }) {
      const { rows } = await pool.query(
        'INSERT INTO machine_token (user_id, token_hash, label) VALUES ($1, $2, $3) RETURNING id',
        [assertUserId(userId), tokenHash, label]
      )
      return { id: Number(rows[0].id) }
    },

    /** The live (not revoked) token and its user, or null. One indexed read; nothing is cached, so a revocation is the
     * very next request's answer. @param {Buffer} tokenHash @returns {Promise<{ id: number, userId: number, lastUsedAt: Date | null } | null>} */
    async findActive (tokenHash) {
      const { rows } = await pool.query('SELECT id, user_id, last_used_at FROM machine_token WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash])
      return rows[0] ? { id: Number(rows[0].id), userId: Number(rows[0].user_id), lastUsedAt: rows[0].last_used_at } : null
    },

    /** Sets last-used to `now` unless it was set within `minIntervalMs` already (so two processes do not both write).
     * @param {number} id @param {Date} now @param {number} minIntervalMs */
    async touch (id, now, minIntervalMs) {
      await pool.query(
        `UPDATE machine_token SET last_used_at = $2
          WHERE id = $1 AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at <= $2::timestamptz - ($3 * interval '1 millisecond'))`,
        [id, now, minIntervalMs]
      )
    },

    /** The user's tokens, oldest first: never a token or a hash. @param {number} userId
     * @returns {Promise<{ id: number, label: string, createdAt: Date, lastUsedAt: Date | null, revokedAt: Date | null }[]>} */
    async listForUser (userId) {
      const { rows } = await pool.query('SELECT id, label, created_at, last_used_at, revoked_at FROM machine_token WHERE user_id = $1 ORDER BY id', [assertUserId(userId)])
      return rows.map((r) => ({ id: Number(r.id), label: r.label, createdAt: r.created_at, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at }))
    },

    /** Revokes a token: 'revoked', 'already' (it was revoked before; the first date stays) or 'missing'.
     * @param {number} id @param {Date} now @returns {Promise<'revoked' | 'already' | 'missing'>} */
    async revoke (id, now) {
      const done = await pool.query('UPDATE machine_token SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING id', [id, now])
      if (done.rows.length) return 'revoked'
      const { rows } = await pool.query('SELECT 1 FROM machine_token WHERE id = $1', [id])
      return rows.length ? 'already' : 'missing'
    }
  }
}

/** @typedef {ReturnType<typeof createMachineTokenStore>} MachineTokenStore */
