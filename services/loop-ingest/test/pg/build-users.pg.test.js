/**
 * T4a, which users the periodic page build covers (build-users-db.js): on a real Postgres with the real migrations.
 * A user other than the owner is built on the timer only while they are in use: a live session seen recently, or a live
 * machine token used recently. Skips without TEST_DATABASE_URL.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate } from '../../src/db.js'
import { createBuildUsersStore, ACTIVE_DAYS } from '../../src/build-users-db.js'

const quiet = () => {}
const DAY = 86_400_000

test('the periodic build covers the owner never (the caller adds them) and every other user in use in the last N days, in id order', { skip }, async () => {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  try {
    await migrate(pool)
    for (const name of ['u2-session', 'u3-old-session', 'u4-expired-session', 'u5-token', 'u6-old-token', 'u7-revoked-token', 'u8-nothing', 'u9-both']) await pool.query('INSERT INTO app_user (username) VALUES ($1)', [name])
    const id = async (/** @type {string} */ name) => Number((await pool.query('SELECT id FROM app_user WHERE username = $1', [name])).rows[0].id)
    const now = new Date('2030-06-01T12:00:00Z')
    const ago = (/** @type {number} */ days) => new Date(now.getTime() - days * DAY)
    let n = 0
    const session = async (/** @type {string} */ name, /** @type {Date} */ seen, /** @type {Date} */ expires) => {
      n += 1
      await pool.query('INSERT INTO app_session (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES ($1, $2, $3, $4, $5)', [Buffer.alloc(32, n), await id(name), ago(60), seen, expires])
    }
    const token = async (/** @type {string} */ name, /** @type {Date | null} */ used, /** @type {Date | null} */ revoked) => {
      n += 1
      await pool.query('INSERT INTO machine_token (user_id, token_hash, last_used_at, revoked_at) VALUES ($1, $2, $3, $4)', [await id(name), Buffer.alloc(32, n), used, revoked])
    }
    await session('u2-session', ago(1), new Date(now.getTime() + 20 * DAY))
    await session('u3-old-session', ago(ACTIVE_DAYS + 5), new Date(now.getTime() + 20 * DAY))
    await session('u4-expired-session', ago(1), new Date(now.getTime() - 1000))
    await token('u5-token', ago(2), null)
    await token('u6-old-token', ago(ACTIVE_DAYS + 1), null)
    await token('u7-revoked-token', ago(1), ago(0))
    await token('u9-both', null, null) // a token never used...
    await session('u9-both', ago(3), new Date(now.getTime() + 20 * DAY)) // ...but a live session
    // the owner (id 1) has a live session and is never listed: the caller names them
    await pool.query('INSERT INTO app_session (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES ($1, 1, $2, $3, $4)', [Buffer.alloc(32, 99), ago(2), ago(1), new Date(now.getTime() + DAY)])
    const store = createBuildUsersStore(pool)
    const got = await store.listActive({ ownerId: 1, now })
    assert.deepEqual(got, [await id('u2-session'), await id('u5-token'), await id('u9-both')])
    // a different window
    assert.deepEqual(await store.listActive({ ownerId: 1, now, days: 400 }), [await id('u2-session'), await id('u3-old-session'), await id('u5-token'), await id('u6-old-token'), await id('u9-both')])
    // the ids are checked
    await assert.rejects(() => store.listActive({ ownerId: /** @type {any} */ ('1'), now }), TypeError)
  } finally { await pool.end(); await db.drop() }
})
