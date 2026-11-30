/**
 * T3: every bearer route acts for its token's user, and the install-wide routes refuse every user but user 1. A real
 * createHandler over stubs (no database): a recording pool, an in-memory machine-token store and document store, spies
 * for the Strava / Garmin sync and the annotator. The same over real rows is in test/pg/machine-token.pg.test.js.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHandler } from '../src/server.js'
import { createBearerCheck } from '../src/auth.js'
import { createExportHandler, createStravaExportHandler, createGarminExportHandler } from '../src/export.js'
import { createAthleteExportHandler } from '../src/athlete.js'
import { createDocumentRoutes } from '../src/documents.js'
import { createFilesExportRoutes } from '../src/files-export.js'
import { createStravaAnnotateRoutes } from '../src/strava-annotate.js'
import { newMachineToken, hashMachineToken, createTokenResolver } from '../src/machine-tokens.js'
import { openIdentify } from './auth-helper.js'

const ENV = 'x'.repeat(40)
const T2 = newMachineToken() // user 2's
const T3 = newMachineToken() // user 3's: connected to neither provider
const T1 = newMachineToken() // a second token of user 1
const REVOKED = newMachineToken() // user 2's, revoked
const UNKNOWN = newMachineToken()
const WRONG_ENV = 'y'.repeat(40)

/** @typedef {{ status: number, body: any, headers: Record<string, string> }} Answer */

/** The whole stack over stubs. `events` is what reached a store, a sync or the annotator, in order. */
async function stack ({ failLookup = false } = {}) {
  /** @type {unknown[][]} */
  const events = []
  const counters = { lookups: 0 }
  const hashes = new Map([[T2, 2], [T1, 1], [REVOKED, 2], [T3, 3]].map(([t, u]) => [hashMachineToken(/** @type {string} */ (t)).toString('hex'), /** @type {number} */ (u)]))
  const store = {
    async findActive (/** @type {Buffer} */ h) {
      counters.lookups++
      if (failLookup) throw new Error('db down: secret-detail')
      const u = hashes.get(h.toString('hex'))
      return u && h.toString('hex') !== hashMachineToken(REVOKED).toString('hex') ? { id: 1, userId: u, lastUsedAt: new Date() } : null
    },
    async touch () {}
  }
  const checkBearer = createBearerCheck(ENV, { log: () => {}, resolveToken: createTokenResolver({ store, log: () => {} }) })
  const pool = /** @type {import('../src/db.js').Queryable} */ (/** @type {unknown} */ ({
    query: async (/** @type {string} */ sql, /** @type {unknown[]} */ values) => { events.push(['sql', sql.replace(/\s+/g, ' ').slice(0, 30), values]); return { rows: [] } }
  }))
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-t3-'))
  fs.mkdirSync(path.join(dataDir, 'extract'))
  fs.writeFileSync(path.join(dataDir, 'extract', 'weight.csv'), 'date,value,source\n')
  const documentStore = {
    async get (/** @type {number} */ userId, /** @type {string} */ kind) { events.push(['doc.get', userId, kind]); return null },
    async put (/** @type {number} */ userId, /** @type {string} */ kind, /** @type {unknown} */ _doc, /** @type {number} */ rev) { events.push(['doc.put', userId, kind]); return { revision: rev + 1, updatedAt: '2030-01-01T00:00:00Z' } }
  }
  const server = http.createServer(createHandler({
    token: ENV,
    checkBearer,
    maxBodyBytes: 100_000,
    pool,
    ping: async () => {},
    insertRawPayload: async (_p, userId, row) => { events.push(['insert', userId, row.automation]); return { id: 5, received_at: '2030-01-01T00:00:00Z' } },
    syncStatus: { health: () => ({}) },
    identify: openIdentify,
    stravaEnabled: true,
    // who has which provider: Strava for users 1 and 2, Garmin for user 1 only; user 3 has neither
    stravaFor: async (/** @type {number} */ userId) => (userId === 1 || userId === 2 ? { runOnce: async () => { events.push(['sync.strava', userId]); return { count: 3 } } } : null),
    garminEnabled: true,
    garminFor: async (/** @type {number} */ userId) => (userId === 1 ? { runOnce: async () => { events.push(['sync.garmin', userId]); return { count: 4 } } } : null),
    garminAvailable: () => true,
    foodRoutes: { handle: async () => false },
    documentRoutes: createDocumentRoutes({ store: /** @type {any} */ (documentStore), checkBearer, log: () => {} }),
    filesExportRoutes: createFilesExportRoutes({ available: () => true, dataDir, siteDir: dataDir, checkBearer, log: (l) => events.push(['files.log', JSON.parse(l).event]) }),
    stravaAnnotateRoutes: createStravaAnnotateRoutes({ checkBearer, annotateFor: async (/** @type {number} */ userId) => (userId === 1 || userId === 2 ? async (/** @type {string} */ id) => { events.push(['annotate', userId, id]); return { id } } : null) }),
    syncRoutes: { handleSync: async () => {}, handleStatus: async () => {} },
    handleExport: createExportHandler({ pool, token: ENV, checkBearer, log: () => {} }),
    handleStravaExport: createStravaExportHandler({ pool, token: ENV, checkBearer, log: () => {} }),
    handleAthleteExport: createAthleteExportHandler({ pool, token: ENV, checkBearer, log: () => {} }),
    handleGarminExport: createGarminExportHandler({ pool, token: ENV, configured: true, available: () => true, checkBearer, log: () => {} })
  }))
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)))
  const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
  return {
    events,
    counters,
    close: () => { fs.rmSync(dataDir, { recursive: true, force: true }); return new Promise((r) => server.close(r)) },
    /** @param {string} method @param {string} p @param {string | undefined} token @param {string} [body] @returns {Promise<Answer>} */
    async call (method, p, token, body) {
      const headers = /** @type {Record<string, string>} */ ({ ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) })
      const res = await fetch(base + p, { method, headers, body })
      const text = await res.text()
      let parsed
      try { parsed = text ? JSON.parse(text) : null } catch { parsed = text }
      return { status: res.status, body: parsed, headers: Object.fromEntries(res.headers) }
    }
  }
}

/** The store calls, each with whether it acted for `userId`: a statement carries the user id among its values (as a number), a fake store gets it first.
 * @param {unknown[][]} events @param {number} userId @returns {boolean[]} */
function actedFor (events, userId) {
  return events.filter((e) => e[0] === 'sql' || e[0] === 'insert' || e[0] === 'doc.get' || e[0] === 'doc.put')
    .map((e) => e[0] === 'sql' ? /** @type {unknown[]} */ (e[2]).includes(userId) : e[1] === userId)
}

/** Every bearer route: method, path, body. */
const ROUTES = /** @type {[string, string, string | undefined][]} */ ([
  ['POST', '/ingest/health-auto-export', '{"data":{}}'],
  ['GET', '/export/raw?automation=a', undefined],
  ['GET', '/export/strava', undefined],
  ['GET', '/export/garmin', undefined],
  ['GET', '/export/athlete', undefined],
  ['GET', '/export/files', undefined],
  ['GET', '/export/file?path=extract/weight.csv', undefined],
  ['GET', '/documents/profile', undefined],
  ['PUT', '/documents/profile', '{"revision":0,"document":{}}'],
  ['POST', '/sync/strava', undefined],
  ['POST', '/sync/garmin', undefined],
  ['POST', '/strava/activities/77/annotate', '{"name":"x"}']
])

test('an unknown, a revoked and a wrong env token are the same 401 on every bearer route (status, body, headers), as is no token', async (t) => {
  const s = await stack()
  t.after(s.close)
  for (const [method, p, body] of ROUTES) {
    const reference = await s.call(method, p, WRONG_ENV, body)
    assert.equal(reference.status, 401, `${method} ${p}`)
    assert.deepEqual(reference.body, { error: 'unauthorized' }, `${method} ${p}`)
    for (const token of [UNKNOWN, REVOKED, 'hct_short', undefined]) {
      const r = await s.call(method, p, token, body)
      assert.deepEqual([r.status, r.body, r.headers['content-type']], [reference.status, reference.body, reference.headers['content-type']], `${method} ${p} ${token?.slice(0, 6)}`)
    }
  }
  assert.deepEqual(s.events, [], 'nothing reached a store, a sync or the annotator')
})

test('the env token behaves as before on every bearer route (user 1)', async (t) => {
  const s = await stack()
  t.after(s.close)
  /** @type {[string, string, string | undefined, number][]} */
  const expected = [
    ['POST', '/ingest/health-auto-export', '{"data":{}}', 202], ['GET', '/export/raw?automation=a', undefined, 200], ['GET', '/export/strava', undefined, 200],
    ['GET', '/export/garmin', undefined, 200], ['GET', '/export/athlete', undefined, 200], ['GET', '/export/files', undefined, 200],
    ['GET', '/export/file?path=extract/weight.csv', undefined, 200], ['GET', '/documents/profile', undefined, 200], ['PUT', '/documents/profile', '{"revision":0,"document":{}}', 200],
    ['POST', '/sync/strava', undefined, 200], ['POST', '/sync/garmin', undefined, 200], ['POST', '/strava/activities/77/annotate', '{"name":"x"}', 200]
  ]
  for (const [method, p, body, status] of expected) assert.equal((await s.call(method, p, ENV, body)).status, status, `${method} ${p}`)
  const acted = actedFor(s.events, 1)
  assert.ok(acted.length >= 6 && acted.every(Boolean), `every store call acted for user 1: ${JSON.stringify(s.events)}`)
  assert.deepEqual(s.events.filter((e) => /^(sync|annotate)/.test(String(e[0]))).map((e) => [e[0], e[1]]), [['sync.strava', 1], ['sync.garmin', 1], ['annotate', 1]], 'the owner\'s own syncs and annotator ran, for user 1')
  // a database token of user 1 is the owner too
  assert.equal((await s.call('POST', '/sync/strava', T1)).status, 200)
})

test('another user\'s token acts for that user on the ingest, the four exports and the documents', async (t) => {
  const s = await stack()
  t.after(s.close)
  for (const [method, p, body] of ROUTES.slice(0, 5)) assert.equal((await s.call(method, p, T2, body)).status, method === 'POST' ? 202 : 200, `${method} ${p}`)
  assert.equal((await s.call('GET', '/documents/profile', T2)).status, 200)
  assert.equal((await s.call('PUT', '/documents/profile', T2, '{"revision":0,"document":{}}')).status, 200)
  const acted = actedFor(s.events, 2)
  assert.ok(acted.length >= 7 && acted.every(Boolean), `every store call acted for user 2: ${JSON.stringify(s.events)}`)
})

test('the provider routes act for the TOKEN\'s user: their own sync / annotator, or "not configured" for a user without that provider; nothing else runs', async (t) => {
  const s = await stack()
  t.after(s.close)
  // user 2 has Strava (so /sync/strava and annotate run as user 2) but no Garmin
  assert.deepEqual((await s.call('POST', '/sync/strava', T2)).body, { ok: true, activities: 3 })
  assert.deepEqual((await s.call('POST', '/strava/activities/77/annotate', T2, '{"name":"x"}')).body, { ok: true, id: '77' })
  const garmin = await s.call('POST', '/sync/garmin', T2)
  assert.deepEqual([garmin.status, garmin.body], [409, { error: 'garmin not configured' }])
  // user 3 has neither: the existing "not configured" answers, while users 1 and 2 are configured
  for (const [p, body, error] of /** @type {[string, string | undefined, string][]} */ ([['/sync/strava', undefined, 'strava not configured'], ['/sync/garmin', undefined, 'garmin not configured'], ['/strava/activities/77/annotate', '{"name":"x"}', 'strava not configured']])) {
    const r = await s.call('POST', p, T3, body)
    assert.deepEqual([r.status, r.body], [409, { error }], p)
  }
  assert.deepEqual(s.events, [['sync.strava', 2], ['annotate', 2, '77']], 'only user 2\'s own Strava ran; nothing ran for user 3, and the owner\'s sync never ran for anybody else')
  assert.ok(!JSON.stringify(s.events).includes(T2))
})

test('a FAILING token lookup is a generic 500 on EVERY bearer route: no hang, no unhandled rejection, nothing acts for anybody, no detail leaks; the env token still works without the database', async (t) => {
  /** @type {unknown[]} */
  const unhandled = []
  const onUnhandled = (/** @type {unknown} */ reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => { process.off('unhandledRejection', onUnhandled) })
  const s = await stack({ failLookup: true })
  t.after(s.close)
  const quiet = console.error
  console.error = () => {} // the handler logs the 500 (no token in it, asserted below)
  t.after(() => { console.error = quiet })
  for (const [method, p, body] of ROUTES) {
    const r = await Promise.race([
      s.call(method, p, T2, body),
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error(`${method} ${p} hung`)), 3000).unref())
    ])
    const answer = /** @type {Answer} */ (r)
    // each route family keeps its own generic 500 body ('internal error' on the handler, 'internal' on documents and files export)
    assert.equal(answer.status, 500, `${method} ${p}`)
    assert.match(answer.body?.error, /^internal( error)?$/, `${method} ${p}`)
    assert.deepEqual(Object.keys(answer.body), ['error'], `${method} ${p}: no detail`)
    assert.ok(!JSON.stringify(answer).includes('secret-detail') && !JSON.stringify(answer).includes(T2), `${method} ${p}`)
  }
  assert.equal(s.counters.lookups, ROUTES.length, 'every route asked the database once')
  assert.deepEqual(s.events.filter((e) => e[0] !== 'files.log'), [], 'nothing reached a store, a sync or the annotator, for anybody')
  // the env token never needs the database
  const before = s.counters.lookups
  assert.equal((await s.call('POST', '/ingest/health-auto-export', ENV, '{"data":{}}')).status, 202)
  assert.equal((await s.call('GET', '/export/files', ENV)).status, 200)
  assert.equal((await s.call('POST', '/sync/strava', ENV)).status, 200)
  assert.equal((await s.call('POST', '/strava/activities/77/annotate', ENV, '{"name":"x"}')).status, 200)
  assert.equal(s.counters.lookups, before, 'the env token made no lookup')
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(unhandled, [], 'no unhandled rejection')
})
