import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHandler, maxBodyBytes, garminConfig } from '../src/server.js'
import { createFoodRoutes } from '../src/food.js'
import { createJournalRoutes } from '../src/journal.js'
import { createDocumentRoutes } from '../src/documents.js'
import { createFilesExportRoutes } from '../src/files-export.js'
import { createBearerCheck } from '../src/auth.js'
import { openIdentify } from './auth-helper.js'

const TOKEN = 'x'.repeat(40)

/** @typedef {import('../src/server.js').HandlerDeps} HandlerDeps @typedef {import('../src/server.js').RouteModule} RouteModule */
/** @typedef {import('node:http').IncomingMessage} Req @typedef {import('node:http').ServerResponse} Res */
/** The running stub server: what the handlers recorded, and one request helper (`body` is the parsed JSON).
 * @typedef {{ calls: unknown[], base: string, close: () => Promise<unknown>,
 *   call: (method: string, path: string, options?: { headers?: Record<string, string>, body?: string }) => Promise<{ status: number, body: any }> }} Stub */

/** Every dependency stubbed: no Postgres, no Strava, no network beyond 127.0.0.1.
 * @param {{ stravaSync?: HandlerDeps['stravaSync'], foodRoutes?: RouteModule, journalRoutes?: RouteModule, documentRoutes?: RouteModule,
 *   filesExportRoutes?: RouteModule, garmin?: Partial<HandlerDeps> }} [options]
 * @returns {Promise<Stub>} */
function setup ({ stravaSync = null, foodRoutes, journalRoutes, documentRoutes, filesExportRoutes, garmin = {} } = {}) {
  /** @type {unknown[]} */
  const calls = []
  /** @param {string} name */
  const mark = (name, status = 200) => async (/** @type {Req} */ req, /** @type {Res} */ res) => {
    calls.push(name)
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ route: name }))
  }
  /** @type {HandlerDeps} */
  const deps = {
    token: TOKEN,
    maxBodyBytes: 64,
    pool: /** @type {import('../src/db.js').Queryable} */ ({}), // never queried: ping and insertRawPayload are stubbed
    ping: async () => { calls.push('ping') },
    insertRawPayload: async (_pool, userId, row) => { calls.push(['insert', userId, row.source, row.byteSize]); return { id: 7, received_at: '2030-01-01T00:00:00Z' } },
    syncStatus: { health: () => ({ degraded: false }) },
    identify: openIdentify,
    stravaEnabled: stravaSync !== null,
    stravaSync,
    foodRoutes: foodRoutes ?? {
      async handle (req, res, url) {
        if (url.pathname !== '/food' && !url.pathname.startsWith('/food/')) return false
        await mark('food')(req, res)
        return true
      }
    },
    ...(journalRoutes ? { journalRoutes } : {}),
    ...(documentRoutes ? { documentRoutes } : {}),
    ...(filesExportRoutes ? { filesExportRoutes } : {}),
    syncRoutes: { handleSync: mark('sync', 202), handleStatus: mark('syncStatus') },
    handleExport: mark('exportRaw'),
    handleStravaExport: mark('exportStrava'),
    handleAthleteExport: mark('exportAthlete'),
    ...garmin
  }
  const server = http.createServer(createHandler(deps))
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
    resolve({
      calls,
      base,
      close: () => new Promise((r) => server.close(r)),
      async call (method, path, { headers = {}, body } = {}) {
        const res = await fetch(base + path, { method, headers, body })
        const text = await res.text()
        return { status: res.status, body: text ? JSON.parse(text) : null }
      }
    })
  }))
}

test('each method + path reaches its handler', async (t) => {
  const s = await setup()
  t.after(s.close)
  /** @type {[string, string, string, number][]} */
  const cases = [
    ['GET', '/sync/status', 'syncStatus', 200],
    ['POST', '/sync', 'sync', 202],
    ['GET', '/export/raw?since=2030-01-01', 'exportRaw', 200],
    ['GET', '/export/strava', 'exportStrava', 200],
    ['GET', '/export/athlete', 'exportAthlete', 200],
    ['GET', '/food/products', 'food', 200],
    ['POST', '/food', 'food', 200]
  ]
  for (const [method, path, route, status] of cases) {
    const r = await s.call(method, path)
    assert.equal(r.status, status, `${method} ${path}`)
    assert.deepEqual(r.body, { route }, `${method} ${path}`)
  }
})

test('GET /healthz pings the pool and reports strava + status health', async (t) => {
  const s = await setup()
  t.after(s.close)
  const r = await s.call('GET', '/healthz')
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, { ok: true, strava: 'disabled', degraded: false }, 'without Garmin the body is the previous one (no garmin key)')
  assert.deepEqual(s.calls, ['ping'])
})

test('unknown paths and wrong methods on known paths answer 404 without reaching a handler', async (t) => {
  const s = await setup()
  t.after(s.close)
  const cases = [
    ['GET', '/'], ['GET', '/nope'], ['GET', '/sync'], ['POST', '/sync/status'],
    ['POST', '/export/raw'], ['DELETE', '/export/strava'], ['GET', '/ingest/health-auto-export'],
    ['GET', '/sync/strava'], ['POST', '/healthz'], ['GET', '/foods'], ['GET', '/export/raw/x']
  ]
  for (const [method, path] of cases) {
    const r = await s.call(method, path)
    assert.equal(r.status, 404, `${method} ${path}`)
    assert.deepEqual(r.body, { error: 'not found' }, `${method} ${path}`)
  }
  assert.deepEqual(s.calls, [], 'no handler ran')
})

test('an unknown /food/* subpath is 404 through the real food routes, never another route', async (t) => {
  const foodRoutes = createFoodRoutes({
    store: /** @type {Parameters<typeof createFoodRoutes>[0]['store']} */ ({}),
    off: /** @type {Parameters<typeof createFoodRoutes>[0]['off']} */ ({}),
    available: () => false,
    settingsAvailable: () => false,
    identify: openIdentify,
    allowedHosts: [],
    log: () => {}
  })
  const s = await setup({ foodRoutes })
  t.after(s.close)
  const h = { 'x-hc-food': '1' }
  for (const path of ['/food/nope', '/food/products/1/extra', '/food/settings/x', '/food/']) {
    const r = await s.call('GET', path, { headers: h })
    assert.equal(r.status, 404, path)
    assert.deepEqual(r.body, { error: 'not_found' }, path)
  }
  // a known food path with the migration missing is 503, proving the dispatch reached food.js
  assert.equal((await s.call('GET', '/food/products', { headers: h })).status, 503)
})

test('/journal/* reaches the real journal routes (503 while its migration is missing, 404 unknown)', async (t) => {
  const journalRoutes = createJournalRoutes({ store: /** @type {Parameters<typeof createJournalRoutes>[0]['store']} */ ({}), available: () => false, identify: openIdentify, allowedHosts: [], log: () => {} })
  const s = await setup({ journalRoutes })
  t.after(s.close)
  const h = { 'x-hc-journal': '1' }
  assert.equal((await s.call('GET', '/journal/settings', { headers: h })).status, 503)
  const r = await s.call('GET', '/journal/nope', { headers: h })
  assert.deepEqual([r.status, r.body], [404, { error: 'not_found' }])
  // without journal routes wired, the outer router still answers its own 404
  const plain = await setup()
  t.after(plain.close)
  assert.deepEqual((await plain.call('GET', '/journal/settings', { headers: h })).body, { error: 'not found' })
})

test('/documents/* reaches the real document routes (401 without the token, 503 while its migration is missing)', async (t) => {
  const documentRoutes = createDocumentRoutes({ store: /** @type {Parameters<typeof createDocumentRoutes>[0]['store']} */ ({}), available: () => false, checkBearer: createBearerCheck(TOKEN, { log: () => {} }), log: () => {} })
  const s = await setup({ documentRoutes })
  t.after(s.close)
  assert.deepEqual((await s.call('GET', '/documents/plan')).body, { error: 'unauthorized' })
  const auth = { authorization: `Bearer ${TOKEN}` }
  assert.deepEqual((await s.call('GET', '/documents/plan', { headers: auth })).body, { error: 'documents_unavailable' })
  // without document routes wired, the outer router still answers its own 404
  const plain = await setup()
  t.after(plain.close)
  assert.deepEqual((await plain.call('GET', '/documents/plan', { headers: auth })).body, { error: 'not found' })
})

test('/export/files and /export/file reach the files export routes in container mode, the plain 404 otherwise', async (t) => {
  const auth = { authorization: `Bearer ${TOKEN}` }
  const routes = (/** @type {boolean} */ available) => createFilesExportRoutes({ available: () => available, dataDir: '/nonexistent', siteDir: '/nonexistent', checkBearer: createBearerCheck(TOKEN, { log: () => {} }), log: () => {} })
  const container = await setup({ filesExportRoutes: routes(true) })
  t.after(container.close)
  assert.deepEqual((await container.call('GET', '/export/files')).body, { error: 'unauthorized' })
  assert.deepEqual((await container.call('GET', '/export/files', { headers: auth })).body, { files: [], site: { processedSeq: 0, error: null, errorSeq: null } })
  assert.deepEqual((await container.call('GET', '/export/file?path=extract/x.csv', { headers: auth })).body, { error: 'not_found' })
  // the other /export/* routes still reach their own handlers
  await container.call('GET', '/export/raw?automation=a', { headers: auth })
  assert.deepEqual(container.calls, ['exportRaw'])
  for (const s of [await setup({ filesExportRoutes: routes(false) }), await setup()]) {
    t.after(s.close)
    for (const p of ['/export/files', '/export/file?path=extract/x.csv']) {
      for (const headers of [{}, auth]) {
        const res = await s.call('GET', p, { headers })
        assert.equal(res.status, 404, p)
        assert.deepEqual(res.body, { error: 'not found' })
      }
    }
  }
})

test('POST /ingest/health-auto-export: bearer, empty / bad / oversized body, then stored', async (t) => {
  const s = await setup()
  t.after(s.close)
  const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  assert.equal((await s.call('POST', '/ingest/health-auto-export', { body: '{}' })).status, 401)
  assert.equal((await s.call('POST', '/ingest/health-auto-export', { headers: { authorization: 'Bearer wrong' }, body: '{}' })).status, 401)
  assert.deepEqual(await s.call('POST', '/ingest/health-auto-export', { headers: auth }), { status: 400, body: { error: 'empty body' } })
  assert.deepEqual(await s.call('POST', '/ingest/health-auto-export', { headers: auth, body: '{nope' }), { status: 400, body: { error: 'body is not valid JSON' } })
  const big = await s.call('POST', '/ingest/health-auto-export', { headers: auth, body: JSON.stringify({ a: 'y'.repeat(100) }) })
  assert.deepEqual(big, { status: 413, body: { error: 'payload too large' } }, 'over maxBodyBytes: a real 413 response, not a reset socket')
  const ok = await s.call('POST', '/ingest/health-auto-export', { headers: auth, body: '{"data":1}' })
  assert.equal(ok.status, 202)
  assert.deepEqual(ok.body, { ok: true, id: '7', received_at: '2030-01-01T00:00:00Z' })
  assert.deepEqual(s.calls, [['insert', 1, 'health-auto-export', 10]])
})

test('POST /ingest/health-auto-export: a \\u0000 anywhere in the JSON (value or key) is a 400 with a code, never stored or a 500', async (t) => {
  const s = await setup()
  t.after(s.close)
  const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const expected = { status: 400, body: { error: 'body contains a \\u0000 character, which cannot be stored', code: 'nul_character' } }
  assert.deepEqual(await s.call('POST', '/ingest/health-auto-export', { headers: auth, body: '{"a":["x\\u0000"]}' }), expected)
  assert.deepEqual(await s.call('POST', '/ingest/health-auto-export', { headers: auth, body: '{"k\\u0000":1}' }), expected)
  assert.deepEqual(s.calls, [], 'nothing stored')
  // an escaped backslash followed by "u0000" is ordinary text, not a NUL
  assert.equal((await s.call('POST', '/ingest/health-auto-export', { headers: auth, body: '{"a":"\\\\u0000"}' })).status, 202)
})

test('a failed bearer check on any token route is logged as a counted event without the token', async (t) => {
  const s = await setup()
  t.after(s.close)
  const orig = console.log
  /** @type {string[]} */
  const lines = []
  console.log = (l) => { lines.push(String(l)) }
  try {
    await s.call('POST', '/ingest/health-auto-export', { headers: { authorization: 'Bearer not-the-token' }, body: '{}' })
    await s.call('POST', '/sync/strava')
  } finally {
    console.log = orig
  }
  const events = lines.map((l) => JSON.parse(l)).filter((e) => e.event === 'unauthorized')
  assert.deepEqual(events.map((e) => [e.path, e.reason]), [['/ingest/health-auto-export', 'invalid'], ['/sync/strava', 'missing']])
  assert.ok(events[1].count > events[0].count, 'counted')
  assert.ok(!lines.join('\n').includes('not-the-token'))
})

test('maxBodyBytes: 8 MB by default (the size loop-web forwards), MAX_BODY_BYTES overrides', () => {
  assert.equal(maxBodyBytes({}), 8 * 1024 * 1024)
  assert.equal(maxBodyBytes({ MAX_BODY_BYTES: '1048576' }), 1048576)
})

/** A raw request whose body is streamed in `chunks` (chunked encoding unless `length` is declared).
 * @param {number} port @param {{ length?: number, chunks: string[] }} body
 * @returns {Promise<{ status: number | undefined, connection: string | undefined, body: unknown }>} */
function rawPost (port, { length, chunks }) {
  return new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...(length ? { 'content-length': length } : {}) }
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/ingest/health-auto-export', headers }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (d) => { text += d })
      res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, body: JSON.parse(text) }))
    })
    req.on('error', reject)
    let i = 0
    const next = () => {
      if (i === chunks.length) return req.end()
      req.write(chunks[i++], () => setTimeout(next, 5))
    }
    next()
  })
}

test('an oversized ingest body gets its 413 response (connection: close) before the socket is closed: declared or streamed', async () => {
  const s = await setup()
  try {
    const port = Number(new URL(s.base).port)
    // a declared Content-Length over the cap: refused before reading the body
    assert.deepEqual(await rawPost(port, { length: 200, chunks: ['y'.repeat(200)] }), { status: 413, connection: 'close', body: { error: 'payload too large' } })
    // chunked, no declared length: the cap is hit while streaming
    assert.deepEqual(await rawPost(port, { chunks: ['{"a":"', 'y'.repeat(40), 'y'.repeat(40), 'y'.repeat(40), '"}'] }), { status: 413, connection: 'close', body: { error: 'payload too large' } })
    assert.deepEqual(s.calls, [], 'nothing stored')
  } finally {
    await s.close()
  }
})

test('POST /sync/strava: 401 without the bearer, 409 when Strava is off, else runs one pull', async (t) => {
  const off = await setup()
  t.after(off.close)
  const auth = { authorization: `Bearer ${TOKEN}` }
  assert.equal((await off.call('POST', '/sync/strava')).status, 401)
  assert.deepEqual(await off.call('POST', '/sync/strava', { headers: auth }), { status: 409, body: { error: 'strava not configured' } })

  let runs = 0
  const on = await setup({ stravaSync: { runOnce: async () => { runs++; return { count: 3 } } } })
  t.after(on.close)
  assert.deepEqual(await on.call('POST', '/sync/strava', { headers: auth }), { status: 200, body: { ok: true, activities: 3 } })
  assert.equal(runs, 1)
  assert.equal((await on.call('GET', '/healthz')).body.strava, 'enabled')
})

test('a handler that throws answers a coarse 500, never the error text', async (t) => {
  const orig = console.error
  console.error = () => {}
  t.after(() => { console.error = orig })
  const s2 = await setup({ stravaSync: { runOnce: async () => { throw new Error('secret db detail') } } })
  t.after(s2.close)
  const r = await s2.call('POST', '/sync/strava', { headers: { authorization: `Bearer ${TOKEN}` } })
  assert.deepEqual(r, { status: 500, body: { error: 'internal error' } })
})

test('importing server.js has no side effects (no listener, no exit without env)', async () => {
  // reaching this file at all proves the import did not call process.exit despite the missing env
  assert.equal(typeof createHandler, 'function')
})

test('GET /export/garmin: without Garmin it is the bearer-checked empty source (401, then 200 [])', async (t) => {
  const s = await setup()
  t.after(s.close)
  assert.equal((await s.call('GET', '/export/garmin')).status, 401)
  assert.deepEqual(await s.call('GET', '/export/garmin', { headers: { authorization: `Bearer ${TOKEN}` } }), { status: 200, body: [] })
})

test('GET /export/garmin reaches the wired Garmin export handler; /healthz reports garmin enabled', async (t) => {
  /** @type {string[]} */
  const hits = []
  const s = await setup({
    garmin: {
      garminEnabled: true,
      handleGarminExport: async (_req, res) => { hits.push('garmin'); res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]') }
    }
  })
  t.after(s.close)
  assert.equal((await s.call('GET', '/export/garmin?since_id=3')).status, 200)
  assert.deepEqual(hits, ['garmin'])
  assert.deepEqual((await s.call('GET', '/healthz')).body, { ok: true, strava: 'disabled', garmin: 'enabled', degraded: false })
})

test('POST /sync/garmin: 401 without the bearer, 409 when Garmin is off, 503 while its migration is unavailable, else one pull', async (t) => {
  const auth = { authorization: `Bearer ${TOKEN}` }
  const off = await setup()
  t.after(off.close)
  assert.equal((await off.call('POST', '/sync/garmin')).status, 401)
  assert.deepEqual(await off.call('POST', '/sync/garmin', { headers: auth }), { status: 409, body: { error: 'garmin not configured' } })

  let runs = 0
  let ready = false
  const on = await setup({ garmin: { garminEnabled: true, garminSync: { runOnce: async () => { runs++; return { count: 2 } } }, garminAvailable: () => ready } })
  t.after(on.close)
  assert.deepEqual(await on.call('POST', '/sync/garmin', { headers: auth }), { status: 503, body: { error: 'garmin_unavailable' } })
  ready = true
  assert.deepEqual(await on.call('POST', '/sync/garmin', { headers: auth }), { status: 200, body: { ok: true, activities: 2 } })
  assert.equal(runs, 1)
})

test('garminConfig: without the env key a valid interval still applies (users\' own keys use it) and an invalid one never stops the service', () => {
  assert.equal(garminConfig({ GARMIN_SYNC_MINUTES: '15' }).syncMinutes, 15)
  assert.equal(garminConfig({ GARMIN_SYNC_MINUTES: '0' }).syncMinutes, 60)
  assert.equal(garminConfig({ GARMIN_SYNC_MINUTES: 'abc' }).enabled, false)
})

test('garminConfig: off without a key (an invalid interval is then ignored); with a key the interval is checked (1-10080, default 60)', () => {
  assert.deepEqual(garminConfig({}), { enabled: false, syncMinutes: 60, keyExpires: null })
  assert.deepEqual(garminConfig({ GARMIN_SYNC_MINUTES: 'abc', GARMIN_API_KEY_EXPIRES: '2031-01-01' }), { enabled: false, syncMinutes: 60, keyExpires: null })
  assert.deepEqual(garminConfig({ GARMIN_API_KEY: 'k', GARMIN_SYNC_MINUTES: '15', GARMIN_API_KEY_EXPIRES: '2031-01-01' }), { enabled: true, syncMinutes: 15, keyExpires: '2031-01-01' })
  assert.equal(garminConfig({ GARMIN_API_KEY: 'k', GARMIN_API_KEY_EXPIRES: '2031-02-30' }).keyExpires, null)
  for (const bad of ['0', '10081', 'abc']) assert.throws(() => garminConfig({ GARMIN_API_KEY: 'k', GARMIN_SYNC_MINUTES: bad }), /^Error: invalid GARMIN_SYNC_MINUTES=/)
  assert.ok(!JSON.stringify(garminConfig({ GARMIN_API_KEY: 'the-secret' })).includes('the-secret'), 'the key is never part of the config object')
})
