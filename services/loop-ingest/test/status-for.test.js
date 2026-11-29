/**
 * GET /sync/status for a signed-in user other than the default one: createStatusFor builds a reduced reader of THAT
 * user's own rows (server.js wires it into createSyncRoutes). Fake pool keyed by user; the real-row version is in
 * test/pg/status.pg.test.js.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHandler } from '../src/server.js'
import { createAuthService } from '../src/sessions.js'
import { createAuthRoutes } from '../src/auth-routes.js'
import { createSyncRoutes } from '../src/sync-routes.js'
import { createStatusFor, createSyncStatus } from '../src/status.js'
import { memoryAuthStore, FAST_SCRYPT } from './auth-helper.js'

/** A pool that answers only the two reads a reduced reader makes, per user id; `fail` makes every query throw. */
function fakePool (/** @type {{ fail?: boolean }} */ o = {}) {
  /** @type {Array<[string, unknown]>} */
  const queries = []
  const shortcuts = /** @type {Record<number, string>} */ ({ 1: '2030-01-01T08:00:00.000Z', 2: '2030-01-02T09:30:00.000Z' })
  return {
    queries,
    /** @param {string} sql @param {unknown[]} [values] */
    async query (sql, values = []) {
      queries.push([sql, values[0]])
      if (o.fail) throw new Error('db down')
      if (/MAX\(received_at\)/.test(sql)) return { rows: [{ last: shortcuts[/** @type {number} */ (values[0])] ?? null }], rowCount: 1 }
      if (/FROM sync_status/.test(sql)) return { rows: [], rowCount: 0 }
      throw new Error(`unexpected query: ${sql}`)
    }
  }
}

/** The fake as the pool type the status readers take. @param {ReturnType<typeof fakePool>} pool @returns {import('../src/db.js').Queryable} */
const db = (pool) => /** @type {any} */ (pool)

test('createStatusFor: the default user gets the live reader, any other user a reduced reader of their own rows (kept, never another user\'s)', async () => {
  const pool = fakePool()
  const live = createSyncStatus({ pool: db(pool), userId: 1, stravaConfigured: true, garminConfigured: false, log: () => {} })
  const statusFor = createStatusFor({ pool: db(pool), defaultUserId: 1, defaultStatus: live, log: () => {} })
  assert.equal(statusFor(1), live)
  const two = statusFor(2)
  assert.notEqual(two, live)
  assert.equal(statusFor(2), two, 'one reader per user, kept')
  const snap = await two.snapshot()
  assert.equal(snap.lastShortcutAt, '2030-01-02T09:30:00.000Z', 'that user\'s own last payload')
  assert.deepEqual([snap.stravaConfigured, snap.garminConfigured, snap.lastStravaOkAt, snap.triggerSeq, snap.lastTriggerAt, snap.garminKeyExpires], [false, false, null, 0, null, null])
  assert.ok(pool.queries.every(([, userId]) => userId === 2), 'every query was for user 2')
  for (const bad of [0, -1, 1.5, NaN, /** @type {any} */ ('2'), /** @type {any} */ (null)]) assert.throws(() => statusFor(bad), TypeError, String(bad))
})

test('a reduced reader never throws: a failing database gives the idle snapshot (logged), not an error', async () => {
  const lines = /** @type {string[]} */ ([])
  const statusFor = createStatusFor({ pool: db(fakePool({ fail: true })), defaultUserId: 1, defaultStatus: /** @type {any} */ ({ snapshot: async () => ({}) }), log: (l) => lines.push(l) })
  const snap = await statusFor(3).snapshot()
  assert.equal(snap.lastShortcutAt, null)
  assert.ok(lines.length >= 1 && lines.every((l) => !l.includes('db down\n')))
})

test('GET /sync/status over HTTP: a second user\'s session gets THAT user\'s snapshot, the owner\'s the live one', async () => {
  const store = memoryAuthStore()
  const auth = createAuthService({ store, log: () => {}, params: FAST_SCRYPT })
  await store.addUser('andrea')
  await auth.setPassword('owner', 'owner has a long password')
  await auth.setPassword('andrea', 'andrea has a long password')
  const pool = fakePool()
  const live = createSyncStatus({ pool: db(pool), userId: 1, stravaConfigured: false, garminConfigured: false, log: () => {} })
  const syncRoutes = createSyncRoutes({
    trigger: /** @type {any} */ ({ handle: () => ({ status: 202, body: { seq: 1 }, done: Promise.resolve() }) }),
    status: live,
    statusFor: createStatusFor({ pool: db(pool), defaultUserId: 1, defaultStatus: live, log: () => {} })
  })
  const none = { handle: async () => false }
  const server = http.createServer(createHandler({
    token: 't'.repeat(40),
    maxBodyBytes: 1024,
    pool: /** @type {any} */ ({}),
    ping: async () => {},
    insertRawPayload: async () => ({ id: 1, received_at: 'x' }),
    syncStatus: { health: () => ({ degraded: false }) },
    stravaEnabled: false,
    stravaSync: null,
    identify: (req) => auth.identify(req),
    authRoutes: createAuthRoutes({ auth, log: () => {}, addressLimit: 1000, usernameLimit: 1000 }),
    foodRoutes: none,
    syncRoutes,
    handleExport: async () => {},
    handleStravaExport: async () => {},
    handleAthleteExport: async () => {}
  }))
  await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)))
  const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
  try {
    /** @param {string} username @param {string} password */
    const cookieOf = async (username, password) => {
      const r = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'x-hc-auth': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) })
      assert.equal(r.status, 200)
      return /** @type {string} */ (r.headers.get('set-cookie')).split(';')[0]
    }
    const one = /** @type {{ lastShortcutAt: string | null }} */ (await (await fetch(`${base}/sync/status`, { headers: { cookie: await cookieOf('owner', 'owner has a long password') } })).json())
    const two = await fetch(`${base}/sync/status`, { headers: { cookie: await cookieOf('andrea', 'andrea has a long password') } })
    assert.equal(two.status, 200)
    assert.equal(two.headers.get('cache-control'), 'no-store')
    const body = /** @type {{ lastShortcutAt: string | null }} */ (await two.json())
    assert.equal(one.lastShortcutAt, '2030-01-01T08:00:00.000Z')
    assert.equal(body.lastShortcutAt, '2030-01-02T09:30:00.000Z')
    assert.deepEqual(pool.queries.filter(([, u]) => u !== 1 && u !== 2), [])
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) }
})
