/**
 * T4b on a real Postgres with the real migrations: the page decision (src/site-routes.js) over REAL users, sessions and the
 * operator script, and the open-mode marker following the database across the first password and a restart. Skips without
 * TEST_DATABASE_URL (see pg-helper.js).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate } from '../../src/db.js'
import { createAuthStore } from '../../src/auth-db.js'
import { createAuthService } from '../../src/sessions.js'
import { createSiteRoutes, createSiteMarker, OPEN_MARKER, SIGNIN_FILE } from '../../src/site-routes.js'
import { run } from '../../scripts/user.js'
import { FAST_SCRYPT } from '../auth-helper.js'

const quiet = () => {}

/** @param {string[]} argv @param {string} [input] @param {import('../../src/db.js').Queryable} pool */
async function userScript (pool, argv, input = '') {
  const sink = () => new Writable({ write (_c, _e, cb) { cb() } })
  return run(argv, { pool, stdin: /** @type {any} */ (Readable.from([input])), stdout: sink(), stderr: sink(), params: FAST_SCRYPT })
}

test('page decision on real rows: open mode, the first password flips it (marker too), each person gets their own tree, a restart decides again from the database', { skip }, async () => {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-site-pg-'))
  for (const f of ['index.html', 'status.json', SIGNIN_FILE]) fs.writeFileSync(path.join(dir, f), 'x')
  /** @type {number[]} */
  const builds = []
  /** @type {http.Server | null} */
  let server = null
  try {
    await migrate(pool, quiet)
    const store = createAuthStore(pool)
    const marker = path.join(dir, OPEN_MARKER)
    const start = () => {
      const auth = createAuthService({ store, log: quiet, params: FAST_SCRYPT, openCacheMs: 0 })
      return { auth, marker: createSiteMarker({ siteDir: dir, isOpen: () => auth.isOpen(), log: quiet }), routes: createSiteRoutes({ identify: (req) => auth.identify(req), siteDir: dir, requestBuild: (id) => { builds.push(id) }, log: quiet }) }
    }
    let svc = start()
    server = http.createServer(async (req, res) => { if (!(await svc.routes.handle(req, res, new URL(/** @type {string} */ (req.url), 'http://x')))) res.writeHead(404).end() })
    await new Promise((r) => /** @type {http.Server} */ (server).listen(0, '127.0.0.1', () => r(undefined)))
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
    /** @param {string} p @param {string} [cookie] @returns {Promise<{ status: number, redirect: string | undefined }>} */
    const ask = (p, cookie) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/site', headers: { host: 'loop-ingest', 'x-hc-site': '1', 'x-hc-site-path': p, ...(cookie ? { cookie } : {}) } }, (res) => {
        res.resume()
        res.on('end', () => resolve({ status: /** @type {number} */ (res.statusCode), redirect: /** @type {string | undefined} */ (res.headers['x-accel-redirect']) }))
      }).on('error', reject)
    })

    // open mode (an upgraded install): the marker, the owner's files for everybody
    await svc.marker.sync()
    assert.equal(fs.existsSync(marker), true)
    assert.deepEqual(await ask('/'), { status: 200, redirect: '/_open/index.html' })
    assert.deepEqual(await ask('/status.json'), { status: 200, redirect: '/_open/status.json' })

    // the operator creates andrea and sets the FIRST password: the marker goes at the next check, the decision at once
    assert.equal(await userScript(pool, ['add', 'andrea']), 0)
    assert.equal(await userScript(pool, ['set-password', 'owner'], 'owner has a long password'), 0)
    await svc.marker.sync()
    assert.equal(fs.existsSync(marker), false, 'a password exists: no marker')
    assert.deepEqual(await ask('/'), { status: 200, redirect: `/_user/${SIGNIN_FILE}` })
    assert.equal((await ask('/status.json')).status, 401)
    assert.equal(await userScript(pool, ['set-password', 'andrea'], 'andrea has a long password'), 0)

    // real sessions: each person gets their own tree and only that
    const owner = await svc.auth.login('owner', 'owner has a long password')
    const andrea = await svc.auth.login('andrea', 'andrea has a long password')
    assert.ok(owner && andrea)
    assert.deepEqual(await ask('/', `hc_session=${owner.token}`), { status: 200, redirect: '/_user/index.html' })
    // andrea's page is not built yet: the "being prepared" answer and one build request for HER
    assert.deepEqual(await ask('/', `hc_session=${andrea.token}`), { status: 202, redirect: undefined })
    assert.deepEqual(builds, [2])
    fs.mkdirSync(path.join(dir, 'users', '2'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'users', '2', 'index.html'), 'y')
    assert.deepEqual(await ask('/', `hc_session=${andrea.token}`), { status: 200, redirect: '/_user/users/2/index.html' })
    assert.deepEqual(await ask('/status.json', `hc_session=${andrea.token}`), { status: 200, redirect: '/_user/users/2/status.json' })
    // a deleted session is no session
    await store.deleteSession((await import('../../src/sessions.js')).hashToken(andrea.token))
    assert.deepEqual(await ask('/', `hc_session=${andrea.token}`), { status: 200, redirect: `/_user/${SIGNIN_FILE}` })

    // a restart: a stale marker left by a crash is removed at start, the decision comes from the database again
    fs.writeFileSync(marker, '')
    svc = start()
    await svc.marker.sync()
    assert.equal(fs.existsSync(marker), false, 'stale marker removed at start')
    assert.deepEqual(await ask('/'), { status: 200, redirect: `/_user/${SIGNIN_FILE}` })
    assert.equal(await svc.auth.isOpen(), false)
  } finally {
    await new Promise((r) => (server ? server.close(() => r(undefined)) : r(undefined)))
    await pool.end()
    await db.drop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
