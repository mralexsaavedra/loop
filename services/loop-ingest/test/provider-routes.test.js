/**
 * T5: the provider routes' edges. The single-user handler shape (`stravaSync` / `garminSync`) serves the OWNER only; a failing
 * per-user lookup is a generic 500 (no detail, no hang); a user with Garmin while the optional tables are missing gets the
 * existing 503; /healthz reads its flags per request (a function), as before for a boolean.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHandler } from '../src/server.js'
import { createBearerCheck } from '../src/auth.js'
import { newMachineToken, hashMachineToken, createTokenResolver } from '../src/machine-tokens.js'
import { openIdentify } from './auth-helper.js'

const ENV = 'x'.repeat(40)
const T2 = newMachineToken()

/** @param {Partial<import('../src/server.js').HandlerDeps>} deps */
async function serve (deps) {
  const hash = hashMachineToken(T2).toString('hex')
  const store = { async findActive (/** @type {Buffer} */ h) { return h.toString('hex') === hash ? { id: 1, userId: 2, lastUsedAt: new Date() } : null }, async touch () {} }
  const checkBearer = createBearerCheck(ENV, { log: () => {}, resolveToken: createTokenResolver({ store, log: () => {} }) })
  const noop = async () => {}
  const server = http.createServer(createHandler({
    token: ENV,
    checkBearer,
    maxBodyBytes: 64,
    pool: /** @type {any} */ ({}),
    ping: noop,
    insertRawPayload: /** @type {any} */ (noop),
    syncStatus: { health: () => ({ degraded: false }) },
    identify: openIdentify,
    stravaEnabled: false,
    foodRoutes: { handle: async () => false },
    syncRoutes: { handleSync: noop, handleStatus: noop },
    handleExport: noop,
    handleStravaExport: noop,
    handleAthleteExport: noop,
    ...deps
  }))
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)))
  const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
  return {
    close: () => new Promise((r) => server.close(r)),
    /** @param {string} method @param {string} p @param {string} [token] */
    async call (method, p, token) {
      const res = await fetch(base + p, { method, headers: token ? { authorization: `Bearer ${token}` } : {} })
      const text = await res.text()
      return { status: res.status, body: text ? JSON.parse(text) : null }
    }
  }
}

test('the single-user shape (stravaSync / garminSync) is the OWNER\'s: the owner\'s token runs it as before, another user\'s gets "not configured" and runs nothing', async (t) => {
  /** @type {string[]} */
  const ran = []
  const s = await serve({
    stravaEnabled: true,
    stravaSync: { runOnce: async () => { ran.push('strava'); return { count: 3 } } },
    garminEnabled: true,
    garminSync: { runOnce: async () => { ran.push('garmin'); return { count: 4 } } },
    garminAvailable: () => true
  })
  t.after(s.close)
  assert.deepEqual((await s.call('POST', '/sync/strava', ENV)).body, { ok: true, activities: 3 })
  assert.deepEqual((await s.call('POST', '/sync/garmin', ENV)).body, { ok: true, activities: 4 })
  assert.deepEqual(ran, ['strava', 'garmin'])
  for (const [p, error] of [['/sync/strava', 'strava not configured'], ['/sync/garmin', 'garmin not configured']]) {
    const r = await s.call('POST', p, T2)
    assert.deepEqual([r.status, r.body], [409, { error }], p)
  }
  assert.deepEqual(ran, ['strava', 'garmin'], 'nothing ran for user 2')
})

test('a failing credential lookup is a generic 500 on both sync routes (no detail, no hang); a configured user while the garmin tables are missing gets 503', async (t) => {
  const quiet = console.error
  console.error = () => {}
  t.after(() => { console.error = quiet })
  const s = await serve({
    stravaFor: async () => { throw new Error('db down: secret-detail') },
    garminFor: async (userId) => (userId === 2 ? { runOnce: async () => ({ count: 1 }) } : null),
    garminAvailable: () => false
  })
  t.after(s.close)
  const strava = await s.call('POST', '/sync/strava', T2)
  assert.deepEqual([strava.status, strava.body], [500, { error: 'internal error' }])
  const garmin = await s.call('POST', '/sync/garmin', T2)
  assert.deepEqual([garmin.status, garmin.body], [503, { error: 'garmin_unavailable' }])
  assert.deepEqual((await s.call('POST', '/sync/garmin', ENV)).body, { error: 'garmin not configured' })
})

test('/healthz reads its provider flags per request when they are functions, and as before when they are booleans', async (t) => {
  let on = false
  const dynamic = await serve({ stravaEnabled: () => on, garminEnabled: () => on })
  t.after(dynamic.close)
  assert.deepEqual((await dynamic.call('GET', '/healthz')).body, { ok: true, strava: 'disabled', degraded: false })
  on = true
  assert.deepEqual((await dynamic.call('GET', '/healthz')).body, { ok: true, strava: 'enabled', garmin: 'enabled', degraded: false })
  const fixed = await serve({ stravaEnabled: true })
  t.after(fixed.close)
  assert.deepEqual((await fixed.call('GET', '/healthz')).body, { ok: true, strava: 'enabled', degraded: false })
})
