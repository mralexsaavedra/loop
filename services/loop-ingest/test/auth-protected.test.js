/**
 * The routes that act for a person (/food/*, /journal/*, POST /sync, GET /sync/status) behind the login, through the
 * real createHandler: 401 without a session, the SESSION's user on every store call, and open mode (no user has a
 * password yet) behaving exactly as before login existed. The bearer-token routes keep acting for user 1.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHandler } from '../src/server.js'
import { createFoodRoutes } from '../src/food.js'
import { createJournalRoutes } from '../src/journal.js'
import { createAuthRoutes } from '../src/auth-routes.js'
import { createAuthService } from '../src/sessions.js'
import { createSyncRoutes } from '../src/sync-routes.js'
import { memoryAuthStore, FAST_SCRYPT } from './auth-helper.js'

/** @typedef {import('../src/server.js').HandlerDeps} HandlerDeps */
const TOKEN = 't'.repeat(40)
const PW1 = 'owner has a long password'
const PW2 = 'andrea has a long password'

/** A store whose every method records `[method, userId]` and answers an empty result. @param {unknown[][]} calls */
function recordingStore (calls) {
  return new Proxy({}, { get: (_t, method) => async (/** @type {unknown} */ userId) => { calls.push([String(method), userId]); return method === 'getDay' || method === 'getSettings' || method === 'getProfile' ? null : [] } })
}

/** @param {{ passwords?: Record<string, string> }} [o] */
async function setup ({ passwords = { owner: PW1, andrea: PW2 } } = {}) {
  const authStore = memoryAuthStore()
  const clock = { t: Date.parse('2030-01-10T12:00:00Z') }
  const now = () => clock.t
  const auth = createAuthService({ store: authStore, now, log: () => {}, params: FAST_SCRYPT })
  for (const [name, pw] of Object.entries(passwords)) {
    if (name !== 'owner') await authStore.addUser(name)
    await auth.setPassword(name, pw)
  }
  /** @type {unknown[][]} */
  const storeCalls = []
  /** @type {unknown[][]} */
  const other = []
  // the status readers answer {who: userId} instead of a real snapshot: enough to tell whose status came back
  const reader = (/** @type {string | number} */ who) => /** @type {any} */ ({ snapshot: async () => ({ who }) })
  const syncRoutes = createSyncRoutes({
    trigger: /** @type {any} */ ({ handle: () => ({ status: 202, body: { seq: 7 }, done: Promise.resolve() }) }),
    status: reader('default'),
    statusFor: (userId) => reader(userId)
  })
  const identify = (/** @type {import('node:http').IncomingMessage} */ req) => auth.identify(req)
  /** @type {HandlerDeps} */
  const deps = {
    token: TOKEN,
    maxBodyBytes: 1024,
    pool: /** @type {any} */ ({}),
    ping: async () => {},
    insertRawPayload: async (_p, userId) => { other.push(['ingest', userId]); return { id: 1, received_at: 'x' } },
    syncStatus: { health: () => ({ degraded: false }) },
    stravaEnabled: false,
    stravaSync: null,
    identify,
    isViewing: (req) => auth.isViewing(req),
    authRoutes: createAuthRoutes({ auth, now, log: () => {}, addressLimit: 1000, usernameLimit: 1000 }),
    foodRoutes: createFoodRoutes({ store: /** @type {any} */ (recordingStore(storeCalls)), off: /** @type {any} */ ({}), identify, log: () => {} }),
    journalRoutes: createJournalRoutes({ store: /** @type {any} */ (recordingStore(storeCalls)), identify, log: () => {} }),
    syncRoutes,
    handleExport: async (_req, res) => { other.push(['export']); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"rows":[]}') },
    handleStravaExport: async () => {},
    handleAthleteExport: async () => {}
  }
  const server = http.createServer(createHandler(deps))
  await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)))
  const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
  /** @param {string} method @param {string} path @param {{ cookie?: string, body?: unknown, headers?: Record<string, string> }} [o] */
  async function call (method, path, { cookie, body, headers = {} } = {}) {
    /** @type {Record<string, string>} */
    const h = { 'x-hc-food': '1', 'x-hc-journal': '1', 'x-hc-auth': '1', ...headers }
    if (cookie) h.cookie = cookie
    if (body !== undefined) h['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null }
  }
  /** Signs in and returns the cookie header. @param {string} username @param {string} password */
  async function session (username, password) {
    const r = await call('POST', '/auth/login', { body: { username, password } })
    assert.equal(r.status, 200)
    return /** @type {string} */ (r.headers.get('set-cookie')).split(';')[0]
  }
  return { call, session, auth, authStore, storeCalls, other, clock, close: () => new Promise((resolve) => server.close(resolve)) }
}

const PROTECTED = /** @type {Array<[string, string, unknown?]>} */ ([
  ['GET', '/food/products'], ['GET', '/food/recipes'], ['GET', '/food/log?date=2030-01-10'], ['GET', '/food/settings'], ['GET', '/food/profile'],
  ['DELETE', '/food/log/5'], ['GET', '/food/off?q=oats'], ['GET', '/food/log/summary?from=2030-01-01&to=2030-01-02'],
  ['GET', '/journal/day?date=2030-01-10'], ['GET', '/journal/settings'], ['GET', '/journal/summary?from=2030-01-01&to=2030-01-02'],
  ['PUT', '/journal/settings', { behaviors: {} }],
  ['POST', '/sync'], ['GET', '/sync/status']
])

test('login required: every person route answers 401 {error: unauthenticated} without a session, and touches no store', async () => {
  const t = await setup()
  try {
    for (const [method, path, body] of PROTECTED) {
      const r = await t.call(method, path, { body })
      assert.equal(r.status, 401, `${method} ${path}`)
      assert.deepEqual(r.body, { error: 'unauthenticated' }, `${method} ${path}`)
      assert.equal(r.headers.get('cache-control'), 'no-store', `${method} ${path}`)
    }
    assert.deepEqual(t.storeCalls, [])
    // a junk or expired cookie is no session either
    assert.equal((await t.call('GET', '/food/products', { cookie: `hc_session=${'A'.repeat(43)}` })).status, 401)
    assert.equal((await t.call('GET', '/sync/status', { cookie: 'hc_session=junk' })).status, 401)
  } finally { await t.close() }
})

test('login required: the earlier admission checks still answer first (Host 421 / header 403 / unknown path 404 / 405), then 401', async () => {
  const t = await setup()
  try {
    assert.equal((await t.call('GET', '/food/products', { headers: { 'x-hc-food': '' } })).status, 403)
    assert.equal((await t.call('GET', '/food/nope')).status, 404)
    assert.equal((await t.call('PATCH', '/food/products/1', { body: {} })).status, 405)
    assert.equal((await t.call('GET', '/food/products')).status, 401)
  } finally { await t.close() }
})

test('/healthz and the bearer routes need no session; ingest and export keep acting for user 1', async () => {
  const t = await setup()
  try {
    assert.equal((await t.call('GET', '/healthz')).status, 200)
    const ex = await t.call('GET', '/export/raw', { headers: { authorization: `Bearer ${TOKEN}` } })
    assert.deepEqual([ex.status, ex.body], [200, { rows: [] }])
    const cookie = await t.session('andrea', PW2)
    // ingest with a session of user 2 still lands on user 1 (machine tokens are user-scoped in a later task)
    const res = await t.call('POST', '/ingest/health-auto-export', { cookie, body: { data: {} }, headers: { authorization: `Bearer ${TOKEN}` } })
    assert.equal(res.status, 202)
    assert.deepEqual(t.other.filter((c) => c[0] === 'ingest'), [['ingest', 1]])
  } finally { await t.close() }
})

test('with a session, every store call carries THAT session\'s user: two users never reach each other\'s rows', async () => {
  const t = await setup()
  try {
    const one = await t.session('owner', PW1)
    const two = await t.session('andrea', PW2)
    for (const [cookie, id] of /** @type {Array<[string, number]>} */ ([[one, 1], [two, 2]])) {
      t.storeCalls.length = 0
      for (const [method, path, body] of PROTECTED.filter((p) => p[0] !== 'POST' || p[1] !== '/sync')) {
        if (path.startsWith('/food/off') || path.startsWith('/sync')) continue
        const r = await t.call(method, path, { cookie, body })
        assert.notEqual(r.status, 401, `${method} ${path}`)
        assert.ok(r.status < 500, `${method} ${path} -> ${r.status}`)
      }
      assert.ok(t.storeCalls.length >= 8, 'the stores were reached')
      assert.deepEqual([...new Set(t.storeCalls.map((c) => c[1]))], [id], `every call acted for user ${id}`)
    }
  } finally { await t.close() }
})

test('GET /sync/status answers the session\'s own status; POST /sync needs a session', async () => {
  const t = await setup()
  try {
    const one = await t.session('owner', PW1)
    const two = await t.session('andrea', PW2)
    assert.deepEqual((await t.call('GET', '/sync/status', { cookie: one })).body, { who: 1 })
    assert.deepEqual((await t.call('GET', '/sync/status', { cookie: two })).body, { who: 2 })
    const s = await t.call('POST', '/sync', { cookie: two })
    assert.deepEqual([s.status, s.body], [202, { seq: 7 }])
  } finally { await t.close() }
})

test('logout and set-password end access at once', async () => {
  const t = await setup()
  try {
    const two = await t.session('andrea', PW2)
    assert.equal((await t.call('GET', '/journal/settings', { cookie: two })).status, 200)
    await t.call('POST', '/auth/logout', { cookie: two })
    assert.equal((await t.call('GET', '/journal/settings', { cookie: two })).status, 401)
    const again = await t.session('andrea', PW2)
    await t.auth.setPassword('andrea', 'a brand new password!')
    assert.equal((await t.call('GET', '/journal/settings', { cookie: again })).status, 401, 'sessions revoked by a password change')
  } finally { await t.close() }
})

test('open mode (no user has a password): every person route behaves as before login, acting for user 1, with no session', async () => {
  const t = await setup({ passwords: {} })
  try {
    for (const [method, path, body] of PROTECTED) {
      if (path.startsWith('/food/off')) continue
      const r = await t.call(method, path, { body })
      assert.notEqual(r.status, 401, `${method} ${path}`)
      assert.ok(r.status < 500, `${method} ${path} -> ${r.status}`)
    }
    assert.ok(t.storeCalls.length >= 8)
    assert.deepEqual([...new Set(t.storeCalls.map((c) => c[1]))], [1])
    assert.deepEqual((await t.call('GET', '/sync/status')).body, { who: 1 })
    const s = await t.call('POST', '/sync')
    assert.deepEqual([s.status, s.body], [202, { seq: 7 }])
    const food = await t.call('GET', '/food/products')
    assert.deepEqual([food.status, food.body], [200, { products: [] }])
    const day = await t.call('GET', '/journal/day?date=2030-01-10')
    assert.deepEqual([day.status, day.body], [200, { day: { date: '2030-01-10', answers: {}, notes: null, updatedAt: null } }])
  } finally { await t.close() }
})

test('open mode flips to login-required as soon as any user has a password', async () => {
  const t = await setup({ passwords: {} })
  try {
    assert.equal((await t.call('GET', '/food/products')).status, 200)
    await t.auth.setPassword('owner', PW1)
    const r = await t.call('GET', '/food/products')
    assert.deepEqual([r.status, r.body], [401, { error: 'unauthenticated' }])
    assert.equal((await t.call('GET', '/sync/status')).status, 401)
    const cookie = await t.session('owner', PW1)
    assert.equal((await t.call('GET', '/food/products', { cookie })).status, 200)
  } finally { await t.close() }
})

test('a database failure while resolving the session is a 500, never an open door', async () => {
  const t = await setup()
  try {
    t.authStore.findSession = async () => { throw new Error('db down') }
    const cookie = 'hc_session=' + 'A'.repeat(43)
    for (const [method, path] of [['GET', '/food/products'], ['GET', '/journal/settings'], ['GET', '/sync/status']]) {
      const r = await t.call(method, path, { cookie })
      assert.equal(r.status, 500, path)
      assert.doesNotMatch(JSON.stringify(r.body), /db down/)
    }
  } finally { await t.close() }
})

test('the coach view: an admin viewing a user who shares READS that user\'s rows on every route and can write nothing, anywhere', async () => {
  const t = await setup()
  try {
    t.authStore.users[1].sharing = true
    const coach = await t.session('owner', PW1)
    const andrea = await t.session('andrea', PW2)
    assert.deepEqual((await t.call('POST', '/auth/view', { cookie: coach, body: { username: 'andrea' } })).body, { viewing: 'andrea' })
    assert.deepEqual((await t.call('GET', '/auth/session', { cookie: coach })).body, { open: false, username: 'owner', admin: true, sharing: false, viewing: 'andrea' })

    t.storeCalls.length = 0
    for (const [method, path] of PROTECTED.filter((p) => p[0] === 'GET' && !p[1].startsWith('/food/off') && !p[1].startsWith('/sync'))) {
      const r = await t.call(method, path, { cookie: coach })
      assert.ok(r.status < 400, `${method} ${path} -> ${r.status}`)
    }
    assert.ok(t.storeCalls.length >= 6)
    assert.deepEqual([...new Set(t.storeCalls.map((c) => c[1]))], [2], 'every read acted for the viewed user')
    assert.deepEqual((await t.call('GET', '/sync/status', { cookie: coach })).body, { who: 2 }, 'the viewed user\'s status')

    t.storeCalls.length = 0
    const writes = /** @type {Array<[string, string, unknown?]>} */ ([
      ['POST', '/food/log', { date: '2030-01-10' }], ['PUT', '/food/settings', { goal: 'maintain' }], ['PUT', '/food/profile', {}], ['POST', '/food/products', {}],
      ['PUT', '/food/products/1', {}], ['DELETE', '/food/products/1'], ['POST', '/food/recipes', {}], ['DELETE', '/food/recipes/1'], ['DELETE', '/food/log/5'],
      ['PUT', '/journal/day?date=2030-01-10', {}], ['PUT', '/journal/settings', { behaviors: {} }], ['POST', '/sync'],
      ['POST', '/admin/users', { username: 'x' }], ['DELETE', '/admin/users/andrea', { confirm: 'andrea' }], ['PUT', '/documents/plan', {}],
      ['PATCH', '/food/log/5', {}], ['POST', '/anything/else', {}], ['DELETE', '/food/unknown']
    ])
    for (const [method, path, body] of writes) {
      const r = await t.call(method, path, { cookie: coach, body })
      assert.deepEqual([r.status, r.body], [403, { error: 'read_only' }], `${method} ${path}`)
    }
    assert.deepEqual(t.storeCalls, [], 'no store was reached by a write')
    assert.deepEqual(t.other, [], 'no ingest either')

    assert.deepEqual((await t.call('POST', '/auth/sharing', { cookie: coach, body: { sharing: true } })).body, { error: 'read_only' }, 'not even the consent switch')
    assert.equal(t.authStore.users[0].sharing, false)

    // the viewed person is untouched and still writes their own rows
    assert.deepEqual((await t.call('GET', '/auth/session', { cookie: andrea })).body.viewing, null)
    const own = await t.call('PUT', '/journal/settings', { cookie: andrea, body: { behaviors: {} } })
    assert.notEqual(own.status, 403)

    assert.equal((await t.call('POST', '/auth/unview', { cookie: coach })).status, 204)
    t.storeCalls.length = 0
    await t.call('GET', '/food/settings', { cookie: coach })
    assert.deepEqual([...new Set(t.storeCalls.map((c) => c[1]))], [1], 'back to their own rows')
    assert.notEqual((await t.call('PUT', '/journal/settings', { cookie: coach, body: { behaviors: {} } })).status, 403, 'and they can write again')
  } finally { await t.close() }
})

test('the coach view ends at the next request when consent is taken back, when the viewer stops being an admin, and at sign-out', async () => {
  const t = await setup()
  try {
    t.authStore.users[1].sharing = true
    const coach = await t.session('owner', PW1)
    const andrea = await t.session('andrea', PW2)
    const whose = async () => { t.storeCalls.length = 0; await t.call('GET', '/food/settings', { cookie: coach }); return t.storeCalls[0][1] }
    await t.call('POST', '/auth/view', { cookie: coach, body: { username: 'andrea' } })
    assert.equal(await whose(), 2)

    assert.deepEqual((await t.call('POST', '/auth/sharing', { cookie: andrea, body: { sharing: false } })).body, { sharing: false })
    assert.equal(await whose(), 1, 'consent taken back: the very next request is the coach\'s own')
    assert.equal((await t.call('GET', '/auth/session', { cookie: coach })).body.viewing, null)
    assert.equal((await t.call('POST', '/auth/view', { cookie: coach, body: { username: 'andrea' } })).status, 403)

    await t.call('POST', '/auth/sharing', { cookie: andrea, body: { sharing: true } })
    assert.equal(await whose(), 1, 'the view ENDED: sharing again does not bring it back by itself')
    assert.equal((await t.call('GET', '/auth/session', { cookie: coach })).body.viewing, null)
    assert.deepEqual((await t.call('POST', '/auth/view', { cookie: coach, body: { username: 'andrea' } })).body, { viewing: 'andrea' }, 'the admin starts it again')
    assert.equal(await whose(), 2)

    // the role: another admin exists, the coach loses theirs, and gets it back
    t.authStore.users[1].admin = true
    assert.equal(await t.authStore.setAdmin(1, false), 'ok')
    assert.equal(await whose(), 1, 'no longer an admin: no view')
    assert.equal(await t.authStore.setAdmin(1, true), 'ok')
    assert.equal(await whose(), 1, 'the role back does not bring the view back')
    await t.call('POST', '/auth/view', { cookie: coach, body: { username: 'andrea' } })
    assert.equal(await whose(), 2)

    await t.call('POST', '/auth/logout', { cookie: coach })
    assert.equal((await t.call('GET', '/food/settings', { cookie: coach })).status, 401)
    const again = await t.session('owner', PW1)
    assert.equal((await t.call('GET', '/auth/session', { cookie: again })).body.viewing, null, 'a new session views nobody')
  } finally { await t.close() }
})

test('who may start a view: only an admin, only somebody who shares, never yourself; one refusal for all, 401 without a session', async () => {
  const t = await setup()
  try {
    const coach = await t.session('owner', PW1)
    const andrea = await t.session('andrea', PW2)
    const view = (/** @type {string | undefined} */ cookie, /** @type {unknown} */ body) => t.call('POST', '/auth/view', { cookie, body })
    assert.deepEqual((await view(undefined, { username: 'andrea' })).body, { error: 'unauthenticated' })
    for (const username of ['andrea', 'nobody', 'owner', 'bad name', '']) {
      const r = await view(coach, { username })
      assert.deepEqual([r.status, r.body], [403, { error: 'not_shared' }], username)
    }
    t.authStore.users[0].sharing = true
    t.authStore.users[1].sharing = true
    assert.deepEqual((await view(andrea, { username: 'owner' })).body, { error: 'not_shared' }, 'not an admin, even when the other shares')
    assert.deepEqual((await view(coach, { username: 'owner' })).body, { error: 'not_shared' }, 'never yourself')
    for (const body of [{}, { username: 1 }, { username: 'andrea', extra: 1 }, []]) assert.deepEqual((await view(coach, body)).body, { error: 'bad_request' })
    assert.equal((await t.call('GET', '/auth/session', { cookie: coach })).body.viewing, null)
    assert.deepEqual((await view(coach, { username: 'Andrea' })).body, { viewing: 'andrea' })
    for (const body of [{}, { sharing: 'yes' }, { sharing: true, x: 1 }]) assert.deepEqual((await t.call('POST', '/auth/sharing', { cookie: andrea, body })).body, { error: 'bad_request' })
    assert.equal((await t.call('POST', '/auth/sharing', { body: { sharing: true } })).status, 401)
  } finally { await t.close() }
})

test('identify is the backstop: a route that forgot the guard still cannot write as the viewed user', async () => {
  const t = await setup()
  try {
    t.authStore.users[1].sharing = true
    const coach = await t.session('owner', PW1)
    await t.call('POST', '/auth/view', { cookie: coach, body: { username: 'andrea' } })
    const req = (/** @type {string} */ method) => /** @type {any} */ ({ method, headers: { cookie: coach } })
    assert.deepEqual(await t.auth.identify(req('GET')), { userId: 2, username: 'andrea', open: false, readOnly: true, viewer: { userId: 1, username: 'owner' } })
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      await assert.rejects(t.auth.identify(req(method)), (/** @type {any} */ err) => err.status === 403 && err.code === 'read_only', method)
    }
  } finally { await t.close() }
})

test('the read-only check costs nothing without a session cookie: a write without one never asks the database about a view', async () => {
  const t = await setup()
  try {
    const before = t.authStore.calls.anyPassword
    const lookups = { n: 0 }
    const find = t.authStore.findSession
    t.authStore.findSession = async (hash, now) => { lookups.n++; return find(hash, now) }
    assert.equal(await t.auth.isViewing(/** @type {any} */ ({ method: 'POST', headers: {} })), false)
    assert.equal(await t.auth.isViewing(/** @type {any} */ ({ method: 'POST', headers: { cookie: 'other=1' } })), false)
    assert.deepEqual([t.authStore.calls.anyPassword - before, lookups.n], [0, 0])
    const r = await t.call('POST', '/ingest/health-auto-export', { headers: { authorization: `Bearer ${TOKEN}` }, body: { data: {} } })
    assert.notEqual(r.status, 403)
    assert.equal(lookups.n, 0, 'the upload route did not read a session either')
  } finally { await t.close() }
})
