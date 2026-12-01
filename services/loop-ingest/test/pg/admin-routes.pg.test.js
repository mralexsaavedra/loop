/**
 * The admin routes (src/admin-routes.js) over a real Postgres with the real migrations and the real stores: add, rename,
 * a token (only its hash stored; it resolves as that user) and a delete that takes the user's rows, sessions and tokens
 * with it and leaves the other users alone. Skips without TEST_DATABASE_URL (pg-helper.js).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate } from '../../src/db.js'
import { createAuthStore } from '../../src/auth-db.js'
import { createAuthService } from '../../src/sessions.js'
import { createMachineTokenStore } from '../../src/machine-token-db.js'
import { createTokenResolver } from '../../src/machine-tokens.js'
import { createUserEraser } from '../../src/user-delete.js'
import { createProviderCredentialStore } from '../../src/provider-credentials-db.js'
import { createAdminRoutes } from '../../src/admin-routes.js'
import { createPasswordLinkStore } from '../../src/password-link-db.js'
import { createPasswordLinks } from '../../src/password-links.js'
import { FAST_SCRYPT } from '../auth-helper.js'

const quiet = () => {}
const PW = 'owner has a long password'

test('add, rename, token and delete through the routes over real rows', { skip }, async (t) => {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  await migrate(pool, quiet)
  const store = createAuthStore(pool)
  const tokens = createMachineTokenStore(pool)
  const auth = createAuthService({ store, log: quiet, params: FAST_SCRYPT })
  await auth.setPassword('owner', PW)
  const credentials = createProviderCredentialStore(pool)
  const links = createPasswordLinks({ store: createPasswordLinkStore(pool), params: FAST_SCRYPT })
  const routes = createAdminRoutes({ auth, store, tokens, links, credentials, providerStatus: async (id) => ({ strava: false, garmin: (await credentials.get(id, 'garmin')) !== null, garminExpires: null }), eraser: createUserEraser(pool), roots: null, log: quiet })
  const server = http.createServer(async (req, res) => { await routes.handle(req, res, new URL(/** @type {string} */ (req.url), 'http://localhost')) })
  await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)))
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); await pool.end(); await db.drop() })
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  const session = /** @type {{ token: string }} */ (await auth.login('owner', PW)).token
  /** @param {string} method @param {string} path @param {unknown} [body] @returns {Promise<{ status: number, body: any }>} */
  async function call (method, path, body) {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'x-hc-admin': '1', cookie: `hc_session=${session}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
    const text = await r.text()
    return { status: r.status, body: text ? JSON.parse(text) : null }
  }

  assert.equal((await call('POST', '/admin/users', { username: 'andrea' })).status, 201)
  assert.equal((await call('POST', '/admin/users', { username: 'maria' })).status, 201)
  assert.equal((await call('POST', '/admin/users', { username: 'maria' })).status, 409)
  assert.equal((await call('PUT', '/admin/users/maria', { username: 'andrea' })).status, 409)
  assert.deepEqual((await call('PUT', '/admin/users/maria', { username: 'mary' })).body, { username: 'mary' })

  const made = await call('POST', '/admin/users/mary/tokens', { label: 'phone' })
  assert.equal(made.status, 201)
  const mary = /** @type {{ id: number }} */ (await store.findUserByUsername('mary'))
  const stored = await pool.query('SELECT user_id, label, token_hash FROM machine_token')
  assert.deepEqual(stored.rows.map((r) => [Number(r.user_id), r.label]), [[mary.id, 'phone']])
  assert.ok(!stored.rows[0].token_hash.toString('hex').includes(made.body.token), 'not the token itself')
  const resolve = createTokenResolver({ store: tokens, log: quiet })
  assert.equal((await resolve(made.body.token))?.userId, mary.id, 'the issued token is that user')
  await tokens.add({ userId: 1, tokenHash: Buffer.alloc(32, 9), label: 'owner token' })
  await store.insertSession({ tokenHash: Buffer.alloc(32, 5), userId: mary.id, now: new Date(), expiresAt: new Date(Date.now() + 60_000) })

  assert.equal((await call('PUT', '/admin/users/mary/garmin', { apiKey: 'garmin-key', expires: '2031-01-31' })).status, 204)
  assert.deepEqual(await credentials.get(mary.id, 'garmin').then((c) => c && [c.provider, /** @type {any} */ (c).apiKey, /** @type {any} */ (c).expires]), ['garmin', 'garmin-key', '2031-01-31'])
  assert.equal(await credentials.get(1, 'garmin'), null, 'only that user')
  assert.deepEqual((await call('GET', '/admin/users/mary/providers')).body, { strava: false, garmin: true, garminExpires: null })

  const link = await call('POST', '/admin/users/mary/password-link')
  assert.equal(link.status, 201)
  assert.deepEqual(await links.redeem(link.body.token, 'mary has a long password'), { ok: true, username: 'mary' })
  assert.equal((await auth.login('mary', 'mary has a long password'))?.username, 'mary', 'the link set a password she can sign in with')
  assert.equal((await call('POST', '/admin/users/mary/password-link')).status, 201, 'a pending link goes with the user below')

  assert.deepEqual((await call('DELETE', '/admin/users/mary', { confirm: 'mary' })).body, { deleted: 'mary', manual: [] })
  assert.deepEqual((await store.listUsers()).map((u) => u.username), ['owner', 'andrea'])
  assert.equal(await resolve(made.body.token), null, 'the deleted user\'s token is refused')
  assert.equal((await pool.query('SELECT 1 FROM app_session WHERE user_id = $1', [mary.id])).rows.length, 0)
  assert.equal((await pool.query('SELECT 1 FROM password_link')).rows.length, 0)
  assert.deepEqual((await pool.query('SELECT label FROM machine_token')).rows.map((r) => r.label), ['owner token'], 'the other users keep theirs')
  assert.equal((await call('GET', '/admin/users')).status, 200, 'the admin is still signed in')
})
