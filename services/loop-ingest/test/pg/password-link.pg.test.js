/**
 * sql/027 on a real Postgres with the real migrations: one link per user, only a hash stored, a link sets the password
 * and ends the sessions once (also when two requests race), expiry, and a user delete takes the link with it. Skips
 * without TEST_DATABASE_URL (pg-helper.js); every test makes and drops its own database.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate } from '../../src/db.js'
import { createAuthStore } from '../../src/auth-db.js'
import { createAuthService } from '../../src/sessions.js'
import { createPasswordLinkStore } from '../../src/password-link-db.js'
import { createPasswordLinks, hashPasswordLink } from '../../src/password-links.js'
import { createUserEraser } from '../../src/user-delete.js'
import { FAST_SCRYPT } from '../auth-helper.js'

const quiet = () => {}

/** @param {import('node:test').TestContext} t */
async function database (t) {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  t.after(async () => { await pool.end(); await db.drop() })
  await migrate(pool, quiet)
  const store = createAuthStore(pool)
  const clock = { t: Date.parse('2030-01-10T12:00:00Z') }
  const auth = createAuthService({ store, log: quiet, params: FAST_SCRYPT, now: () => clock.t })
  const links = createPasswordLinks({ store: createPasswordLinkStore(pool), params: FAST_SCRYPT, now: () => clock.t, onPasswordSet: () => auth.passwordChanged() })
  const andrea = /** @type {{ id: number }} */ (await store.addUser('andrea'))
  return { pool, store, auth, links, clock, andrea }
}

test('a link is stored as a hash, one per user, and sets that user\'s password once, ending their sessions', { skip }, async (t) => {
  const { pool, store, auth, links, andrea } = await database(t)
  await auth.setPassword('owner', 'owner has a long password')
  await auth.setPassword('andrea', 'andrea has a long password')
  const session = /** @type {{ token: string }} */ (await auth.login('andrea', 'andrea has a long password'))
  assert.ok(session.token)
  const first = await links.issue(andrea.id)
  const second = await links.issue(andrea.id)
  const rows = (await pool.query('SELECT user_id, token_hash, expires_at FROM password_link')).rows
  assert.equal(rows.length, 1, 'the new link replaced the old one')
  assert.ok(rows[0].token_hash.equals(hashPasswordLink(second.token)))
  assert.equal(rows[0].expires_at.toISOString(), '2030-01-12T12:00:00.000Z')
  assert.deepEqual(await links.redeem(first.token, 'a completely new password'), { ok: false, reason: 'invalid_link' })

  assert.deepEqual(await links.redeem(second.token, 'short'), { ok: false, reason: 'invalid_password' })
  assert.equal((await pool.query('SELECT 1 FROM password_link')).rows.length, 1, 'a refused password keeps the link')
  assert.deepEqual(await links.redeem(second.token, 'a completely new password'), { ok: true, username: 'andrea' })
  assert.equal((await pool.query('SELECT 1 FROM password_link')).rows.length, 0)
  assert.equal((await pool.query('SELECT 1 FROM app_session WHERE user_id = $1', [andrea.id])).rows.length, 0, 'their sessions ended')
  assert.equal(await auth.login('andrea', 'andrea has a long password'), null)
  assert.equal((await auth.login('andrea', 'a completely new password'))?.username, 'andrea')
  assert.equal((await auth.login('owner', 'owner has a long password'))?.username, 'owner', 'nobody else changed')
  assert.deepEqual(await links.redeem(second.token, 'yet another password!'), { ok: false, reason: 'invalid_link' }, 'used once')
  assert.equal((await store.listUsers()).length, 2)
})

test('two requests with the same link: exactly one sets the password', { skip }, async (t) => {
  const { auth, links, andrea } = await database(t)
  const { token } = await links.issue(andrea.id)
  const results = await Promise.all([links.redeem(token, 'the first new password'), links.redeem(token, 'the second new password')])
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true])
  const winner = results[0].ok ? 'the first new password' : 'the second new password'
  const loser = results[0].ok ? 'the second new password' : 'the first new password'
  assert.equal((await auth.login('andrea', winner))?.username, 'andrea')
  assert.equal(await auth.login('andrea', loser), null)
})

test('a link ends after 48 hours, a first password by link ends open mode at once, and deleting the user deletes their link', { skip }, async (t) => {
  const { pool, auth, links, clock, andrea } = await database(t)
  const old = await links.issue(andrea.id)
  clock.t += 48 * 3_600_000
  assert.deepEqual(await links.redeem(old.token, 'a completely new password'), { ok: false, reason: 'invalid_link' })
  assert.equal(await auth.isOpen(), true)
  const fresh = await links.issue(andrea.id)
  assert.equal((await pool.query('SELECT 1 FROM password_link')).rows.length, 1)
  assert.equal((await links.redeem(fresh.token, 'a completely new password')).ok, true)
  assert.equal(await auth.isOpen(), false, 'no 2-second window in this process')
  await links.issue(andrea.id)
  assert.notEqual(await createUserEraser(pool).erase(andrea.id), null)
  assert.equal((await pool.query('SELECT 1 FROM password_link')).rows.length, 0)
})
