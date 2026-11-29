/**
 * Fail closed: when the open-mode check cannot reach the database, every route a person uses answers 500 and serves no
 * data, no store is touched and nothing is scheduled (the check never answers "open" by default). Through the real
 * createHandler with the real auth service over a store whose password check throws.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHandler } from '../src/server.js'
import { createFoodRoutes } from '../src/food.js'
import { createJournalRoutes } from '../src/journal.js'
import { createAuthService } from '../src/sessions.js'
import { createSyncRoutes } from '../src/sync-routes.js'
import { memoryAuthStore, FAST_SCRYPT } from './auth-helper.js'

async function setup () {
  const store = memoryAuthStore()
  store.anyPassword = async () => { throw new Error('connection refused') }
  const auth = createAuthService({ store, log: () => {}, params: FAST_SCRYPT })
  /** @type {unknown[][]} */
  const touched = []
  const recording = new Proxy({}, { get: (_t, method) => async () => { touched.push([String(method)]); return [] } })
  const identify = (/** @type {import('node:http').IncomingMessage} */ req) => auth.identify(req)
  const syncRoutes = createSyncRoutes({
    trigger: /** @type {any} */ ({ handle: () => { touched.push(['trigger']); return { status: 202, body: { seq: 1 }, done: Promise.resolve() } } }),
    status: /** @type {any} */ ({ snapshot: async () => { touched.push(['status']); return { who: 'default' } } }),
    statusFor: () => /** @type {any} */ ({ snapshot: async () => { touched.push(['statusFor']); return { who: 'user' } } })
  })
  const none = { handle: async () => false }
  const errors = console.error
  console.error = () => {}
  const server = http.createServer(createHandler({
    token: 't'.repeat(40),
    maxBodyBytes: 1024,
    pool: /** @type {any} */ ({}),
    ping: async () => {},
    insertRawPayload: async () => ({ id: 1, received_at: 'x' }),
    syncStatus: { health: () => ({ degraded: false }) },
    stravaEnabled: false,
    stravaSync: null,
    identify,
    foodRoutes: createFoodRoutes({ store: /** @type {any} */ (recording), off: /** @type {any} */ ({}), identify, log: () => {} }),
    journalRoutes: createJournalRoutes({ store: /** @type {any} */ (recording), identify, log: () => {} }),
    authRoutes: none,
    syncRoutes,
    handleExport: async () => {},
    handleStravaExport: async () => {},
    handleAthleteExport: async () => {}
  }))
  await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)))
  const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
  return {
    touched,
    base,
    close: async () => { console.error = errors; await new Promise((resolve) => server.close(resolve)) }
  }
}

const ROUTES = /** @type {Array<[string, string, unknown?]>} */ ([
  ['GET', '/food/products'], ['GET', '/food/recipes'], ['GET', '/food/log?date=2030-01-10'], ['GET', '/food/settings'], ['GET', '/food/profile'],
  ['DELETE', '/food/log/5'], ['GET', '/food/log/summary?from=2030-01-01&to=2030-01-02'],
  ['GET', '/journal/day?date=2030-01-10'], ['GET', '/journal/settings'], ['GET', '/journal/summary?from=2030-01-01&to=2030-01-02'],
  ['PUT', '/journal/settings', { behaviors: {} }],
  ['POST', '/sync'], ['GET', '/sync/status']
])

test('a database failure in the open-mode check answers 500 on /food/*, /journal/*, POST /sync and GET /sync/status, and serves no data (fail closed)', async () => {
  const t = await setup()
  try {
    for (const [method, path, body] of ROUTES) {
      /** @type {Record<string, string>} */
      const headers = { 'x-hc-food': '1', 'x-hc-journal': '1' }
      if (body !== undefined) headers['content-type'] = 'application/json'
      const res = await fetch(t.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
      const text = await res.text()
      assert.equal(res.status, 500, `${method} ${path}`)
      assert.match(text, /^\{"error":"internal( error)?"\}$/, `${method} ${path}`)
      assert.ok(!/products|recipes|who|seq|answers|behaviors/.test(text), `${method} ${path} serves no data: ${text}`)
    }
    assert.deepEqual(t.touched, [], 'no store, trigger or status reader was reached')
  } finally { await t.close() }
})
