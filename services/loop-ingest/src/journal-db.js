/**
 * Postgres access for the behaviour journal (sql/010_journal.sql + 020). Every method takes the user id first
 * (assertUserId) and only reads or writes that user's rows. Every query is parameterized; the
 * date comes back as a YYYY-MM-DD string (to_char, so no timezone ever shifts it), timestamps as ISO.
 * Validation lives in journal.js; this module only stores what it is given.
 */
import { assertUserId } from './tenancy.js'
/** @typedef {import('./journal.js').StoredJournalDay} StoredJournalDay */
const DAY_COLS = "to_char(date, 'YYYY-MM-DD') AS date, answers, notes, updated_at"

/** @param {unknown} v a timestamp column (Date or string) @returns {string | null} */
function iso (v) {
  if (v == null) return null
  const d = new Date(/** @type {string | number | Date} */ (v))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** A journal_day row (DAY_COLS) as the API's day; `answers` was validated on write (journal.js validateDay).
 * @param {any} r @returns {StoredJournalDay} */
export function dayFromRow (r) {
  const answers = r && r.answers && typeof r.answers === 'object' && !Array.isArray(r.answers) ? r.answers : {}
  return { date: r.date, answers, notes: r.notes ?? null, updatedAt: iso(r.updated_at) }
}

/** @param {import('./db.js').Queryable} pool @returns {import('./journal.js').JournalStore} */
export function createJournalStore (pool) {
  return {
    /** The stored day, or null when the date was never journaled. */
    async getDay (userId, date) {
      const { rows } = await pool.query(`SELECT ${DAY_COLS} FROM journal_day WHERE user_id = $1 AND date = $2::date`, [assertUserId(userId), date])
      return rows[0] ? dayFromRow(rows[0]) : null
    },

    /** Full replace of one day (idempotent upsert). */
    async putDay (userId, { date, answers, notes }) {
      const { rows } = await pool.query(
        `INSERT INTO journal_day (user_id, date, answers, notes) VALUES ($1, $2::date, $3::jsonb, $4)
         ON CONFLICT (user_id, date) DO UPDATE SET answers = EXCLUDED.answers, notes = EXCLUDED.notes, updated_at = now()
         RETURNING ${DAY_COLS}`,
        [assertUserId(userId), date, JSON.stringify(answers), notes]
      )
      return dayFromRow(rows[0])
    },

    /** An emptied day (no answer, no note) is removed: "not journaled" again. */
    async deleteDay (userId, date) {
      await pool.query('DELETE FROM journal_day WHERE user_id = $1 AND date = $2::date', [assertUserId(userId), date])
    },

    async listRange (userId, from, to) {
      const { rows } = await pool.query(
        `SELECT ${DAY_COLS} FROM journal_day WHERE user_id = $1 AND date BETWEEN $2::date AND $3::date ORDER BY date`,
        [assertUserId(userId), from, to]
      )
      return rows.map(dayFromRow)
    },

    /** The switched-off behaviour keys (no row yet = none). */
    async getDisabled (userId) {
      const { rows } = await pool.query('SELECT disabled FROM journal_settings WHERE user_id = $1', [assertUserId(userId)])
      return Array.isArray(rows[0]?.disabled) ? rows[0].disabled : []
    },

    async setDisabled (userId, disabled) {
      const { rows } = await pool.query(
        `INSERT INTO journal_settings (user_id, disabled) VALUES ($1, $2::text[])
         ON CONFLICT (user_id) DO UPDATE SET disabled = EXCLUDED.disabled, updated_at = now()
         RETURNING disabled`,
        [assertUserId(userId), disabled]
      )
      return Array.isArray(rows[0]?.disabled) ? rows[0].disabled : []
    }
  }
}
