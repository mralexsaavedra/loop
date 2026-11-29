/**
 * The stored Shortcut payloads' persistence (sql/001_init.sql: raw_payload): the ingest insert, the paged
 * /export/raw read and the newest receipt time GET /sync/status reports. Plain `fn(pool, ...)` functions; the
 * ingest route (server.js), the export handler (export.js) and the sync status (status.js) call them. Never
 * imports the pg driver (db.js owns the pool), so the route modules stay importable without it.
 */

import { assertUserId } from './tenancy.js'

/** @typedef {import('./db.js').Queryable} Queryable */
/** One Shortcut payload to store (server.js /ingest): the Automation-* / Session-Id request headers as sent (null
 * when absent), the body's size and its parsed JSON.
 * @typedef {string | string[] | null} HeaderValue
 * @typedef {{ source: string, automation: HeaderValue, aggregation: HeaderValue, period: HeaderValue,
 *   sessionId: HeaderValue, byteSize: number, payload: unknown }} RawPayloadRecord */

/** Stores one payload for the user: its {id, received_at} row. @param {Queryable} pool @param {number} userId @param {RawPayloadRecord} record
 * @returns {Promise<{ id: string, received_at: Date }>} */
export async function insertRawPayload (pool, userId, record) {
  const { rows } = await pool.query(
    `INSERT INTO raw_payload (user_id, source, automation, aggregation, period, session_id, byte_size, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, received_at`,
    [
      assertUserId(userId),
      record.source,
      record.automation,
      record.aggregation,
      record.period,
      record.sessionId,
      record.byteSize,
      record.payload
    ]
  )
  return rows[0]
}

/**
 * The byte budget of one /export/raw page: payloads are up to MAX_BODY_BYTES (8 MB) each, so 500 of them could
 * be gigabytes in the service's memory (512 MB limit). A page stops after the payload that takes the sum of
 * `byte_size` past it; it always holds at least one row, so the cursor always advances.
 */
export const EXPORT_PAGE_BYTES = 32 * 1024 * 1024

/**
 * One page of stored payloads, oldest first: { rows, more }. First the ids + sizes of up to `limit` rows (never
 * the payloads), then the payloads of the prefix that fits `maxBytes`. `more` = the budget, not the row limit,
 * cut the page: rows after it exist (GET /export/raw sends it as `X-Has-More`).
 */
/** @param {Queryable} pool @param {number} userId
 * @param {{ automation: string, sinceId: string | number, limit: number, maxBytes?: number }} query
 * @returns {Promise<{ rows: { id: string, received_at: Date, payload: unknown }[], more: boolean }>} */
export async function listRawPayloads (pool, userId, { automation, sinceId, limit, maxBytes = EXPORT_PAGE_BYTES }) {
  assertUserId(userId)
  const { rows: sizes } = await pool.query(
    `SELECT id, byte_size
       FROM raw_payload
      WHERE user_id = $4 AND automation = $1 AND id > $2
      ORDER BY id ASC
      LIMIT $3`,
    [automation, sinceId, limit, userId]
  )
  if (!sizes.length) return { rows: [], more: false }
  let taken = 0
  let bytes = 0
  while (taken < sizes.length && (taken === 0 || bytes < maxBytes)) bytes += Number(sizes[taken++].byte_size) || 0
  const { rows } = await pool.query(
    `SELECT id, received_at, payload
       FROM raw_payload
      WHERE user_id = $4 AND automation = $1 AND id > $2 AND id <= $3
      ORDER BY id ASC`,
    [automation, sinceId, String(sizes[taken - 1].id), userId]
  )
  return { rows, more: taken < sizes.length }
}

/** The newest payload's receipt time (raw `received_at`, null when none is stored). */
/** @param {Queryable} pool @param {number} userId @returns {Promise<Date | null | undefined>} */
export async function lastRawPayloadAt (pool, userId) {
  const { rows } = await pool.query('SELECT MAX(received_at) AS last FROM raw_payload WHERE user_id = $1', [assertUserId(userId)])
  return rows[0]?.last
}
