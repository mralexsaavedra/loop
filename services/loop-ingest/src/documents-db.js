/**
 * Postgres access for the user's documents (sql/012_documents.sql + 021): one row per (user, kind) with its JSON
 * document, a revision counter and updated_at. Every method takes the user id first (assertUserId). Every query is parameterized. Validation lives in documents.js; this
 * module only stores what it is given.
 *
 * put() is a compare-and-set on the revision: `expected` 0 inserts the first row (nothing when one exists),
 * any other value updates only the row still at that revision. A lost race returns null (the route's 409);
 * never an overwrite.
 */

import { assertUserId } from './tenancy.js'

/** @typedef {import('./documents.js').DocumentRow} DocumentRow */

/** An app_document row as {data, revision, updatedAt}, null for no row. @param {any} r @returns {DocumentRow | null} */
function rowOf (r) {
  if (!r) return null
  const d = new Date(r.updated_at)
  return { data: r.data, revision: Number(r.revision), updatedAt: Number.isNaN(d.getTime()) ? null : d.toISOString() }
}

/** @param {import('./db.js').Queryable} pool @returns {import('./documents.js').DocumentStore} */
export function createDocumentStore (pool) {
  return {
    /** The user's kind row ({data, revision, updatedAt}) or null before its first save. */
    /** @param {number} userId @param {string} kind */
    async get (userId, kind) {
      const { rows } = await pool.query('SELECT data, revision, updated_at FROM app_document WHERE user_id = $1 AND kind = $2', [assertUserId(userId), kind])
      return rowOf(rows[0])
    },

    /** Saves `data` when the stored revision is `expected` (0 = no row yet): the new row, or null on a conflict. */
    /** @param {number} userId @param {string} kind @param {unknown} data @param {number} expected */
    async put (userId, kind, data, expected) {
      assertUserId(userId)
      const json = JSON.stringify(data)
      const { rows } = expected === 0
        ? await pool.query(
          `INSERT INTO app_document (user_id, kind, data, revision) VALUES ($1, $2, $3, 1)
           ON CONFLICT (user_id, kind) DO NOTHING
           RETURNING data, revision, updated_at`,
          [userId, kind, json])
        : await pool.query(
          `UPDATE app_document SET data = $3, revision = revision + 1, updated_at = now()
           WHERE user_id = $1 AND kind = $2 AND revision = $4
           RETURNING data, revision, updated_at`,
          [userId, kind, json, expected])
      return rowOf(rows[0])
    }
  }
}
