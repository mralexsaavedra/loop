/**
 * sql/026 on a real Postgres with the real migrations: the first user is the admin after the migration, new users are
 * neither admin nor sharing, the session carries both flags, and the last admin is never turned off (also when two
 * removals race). Skips without TEST_DATABASE_URL (pg-helper.js); every test makes and drops its own database.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate } from '../../src/db.js'
import { createAuthStore } from '../../src/auth-db.js'

const quiet = () => {}

/** @param {import('node:test').TestContext} t */
async function database (t) {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  t.after(async () => { await pool.end(); await db.drop() })
  await migrate(pool, quiet)
  return { pool, store: createAuthStore(pool) }
}

test('after the migration user 1 is the admin and nobody shares; a new user is neither', { skip }, async (t) => {
  const { store } = await database(t)
  const added = await store.addUser('andrea')
  const flags = (await store.listUsers()).map((u) => [u.id, u.admin, u.sharing])
  assert.deepEqual(flags, [[1, true, false], [added?.id, false, false]])
  const andrea = await store.findUserByUsername('andrea')
  assert.deepEqual([andrea?.admin, andrea?.sharing], [false, false])
})

test('setSharing and setAdmin change one user; the session row reads both flags; unknown users are missing', { skip }, async (t) => {
  const { store } = await database(t)
  const andrea = /** @type {{ id: number }} */ (await store.addUser('andrea'))
  const hash = Buffer.alloc(32, 7)
  const now = new Date('2030-01-01T00:00:00Z')
  await store.insertSession({ tokenHash: hash, userId: andrea.id, now, expiresAt: new Date(now.getTime() + 60_000) })
  const before = await store.findSession(hash, now)
  assert.deepEqual([before?.admin, before?.sharing], [false, false])

  assert.equal(await store.setSharing(andrea.id, true), true)
  assert.equal(await store.setAdmin(andrea.id, true), 'ok')
  const after = await store.findSession(hash, now)
  assert.deepEqual([after?.admin, after?.sharing], [true, true])
  const owner = (await store.listUsers())[0]
  assert.deepEqual([owner.admin, owner.sharing], [true, false], 'the other user is untouched')

  assert.equal(await store.setSharing(999, true), false)
  assert.equal(await store.setAdmin(999, true), 'missing')
  assert.equal(await store.setAdmin(999, false), 'missing')
})

test('the last admin is never turned off: alone, and when two admins are turned off at the same time', { skip }, async (t) => {
  const { store } = await database(t)
  const andrea = /** @type {{ id: number }} */ (await store.addUser('andrea'))
  assert.equal(await store.setAdmin(1, false), 'last')
  assert.equal(await store.setAdmin(andrea.id, false), 'ok', 'turning off a user who is not an admin changes nothing')
  assert.equal((await store.listUsers())[0].admin, true)

  for (let round = 0; round < 5; round++) {
    await store.setAdmin(1, true)
    await store.setAdmin(andrea.id, true)
    const results = await Promise.all([store.setAdmin(1, false), store.setAdmin(andrea.id, false)])
    assert.deepEqual([...results].sort(), ['last', 'ok'], `round ${round}`)
    assert.equal((await store.listUsers()).filter((u) => u.admin).length, 1, `round ${round}`)
  }
})

test('the view of a session (sql/028) counts only while the viewer is an admin, the viewed user shares and is somebody else; deleting the viewed user clears it', { skip }, async (t) => {
  const { pool, store } = await database(t)
  const andrea = /** @type {{ id: number }} */ (await store.addUser('andrea'))
  const hash = Buffer.alloc(32, 3)
  const now = new Date('2030-01-01T00:00:00Z')
  await store.insertSession({ tokenHash: hash, userId: 1, now, expiresAt: new Date(now.getTime() + 60_000) })
  const viewing = async () => (await store.findSession(hash, now))?.viewing ?? null
  assert.equal(await viewing(), null)
  assert.equal(await store.setViewing(hash, andrea.id, now), true)
  assert.equal(await viewing(), null, 'she does not share')
  await store.setSharing(andrea.id, true)
  assert.deepEqual(await viewing(), { userId: andrea.id, username: 'andrea' })
  await store.setAdmin(andrea.id, true)
  await store.setAdmin(1, false)
  assert.equal(await viewing(), null, 'the viewer is no longer an admin')
  await store.setAdmin(1, true)
  assert.equal(await viewing(), null, 'the view ended with the role: it does not come back with it')
  assert.deepEqual((await pool.query('SELECT viewing_user_id FROM app_session')).rows, [{ viewing_user_id: null }])
  await store.setViewing(hash, andrea.id, now)
  assert.deepEqual(await viewing(), { userId: andrea.id, username: 'andrea' })
  // a second session of another admin viewing somebody else is untouched by andrea's consent
  const pablo = /** @type {{ id: number }} */ (await store.addUser('pablo'))
  await store.setSharing(pablo.id, true)
  const other = Buffer.alloc(32, 8)
  await store.insertSession({ tokenHash: other, userId: andrea.id, now, expiresAt: new Date(now.getTime() + 60_000) })
  await store.setViewing(other, pablo.id, now)
  await store.setSharing(andrea.id, true)
  assert.deepEqual(await viewing(), { userId: andrea.id, username: 'andrea' }, 'turning sharing ON ends nothing')
  await store.setSharing(andrea.id, false)
  assert.equal(await viewing(), null)
  await store.setSharing(andrea.id, true)
  assert.equal(await viewing(), null, 'consent taken back ENDED the view: giving it again starts nothing')
  assert.deepEqual((await store.findSession(other, now))?.viewing, { userId: pablo.id, username: 'pablo' }, 'another view is untouched')
  await store.setViewing(hash, andrea.id, now)
  await store.setViewing(hash, 1, now)
  await store.setSharing(1, true)
  assert.equal(await viewing(), null, 'never yourself')
  assert.equal(await store.setViewing(hash, null, now), true)
  assert.equal(await store.setViewing(Buffer.alloc(32, 4), andrea.id, now), false, 'no such session')
  assert.equal(await store.setViewing(hash, andrea.id, new Date(now.getTime() + 120_000)), false, 'an expired session')

  await store.setViewing(hash, andrea.id, now)
  await pool.query('DELETE FROM app_user WHERE id = $1', [andrea.id])
  const row = (await pool.query('SELECT viewing_user_id FROM app_session')).rows
  assert.deepEqual(row, [{ viewing_user_id: null }], 'the session stays, the view is cleared')
  assert.equal((await store.findSession(hash, now))?.userId, 1)
})
