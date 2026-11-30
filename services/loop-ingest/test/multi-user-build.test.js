/**
 * T4a end to end over HTTP, without Postgres or astro: three users (owner, andrea, dad) signed in with cookies, the REAL
 * handler, routes, per-user triggers / statuses / serialised builder and the REAL child spawner, with a stand-in for
 * scripts/refresh.mjs that does what the real one does with its environment (reads its data root, publishes into its
 * site dir with status.json, calls back into the server with its INGEST_TOKEN). Asserts what each user's click built
 * and where, each user's own sequence and status, serialisation, failure isolation and the run credential's lifetime.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHandler } from '../src/server.js'
import { createAuthService } from '../src/sessions.js'
import { createAuthRoutes } from '../src/auth-routes.js'
import { createSyncRoutes } from '../src/sync-routes.js'
import { createSyncStatus } from '../src/status.js'
import { createSyncTrigger } from '../src/trigger.js'
import { createUserBuilds } from '../src/user-builds.js'
import { createRunCredentials, withRunCredential } from '../src/run-credentials.js'
import { createBearerCheck } from '../src/auth.js'
import { createFilesExportRoutes } from '../src/files-export.js'
import { createSiteRoutes } from '../src/site-routes.js'
import { writeJson } from '../src/http.js'
import { userRoots, userBuildDir } from '../../../lib/user-paths.mjs'
import { memoryAuthStore, FAST_SCRYPT } from './auth-helper.js'

const ENV_TOKEN = 'e'.repeat(48)
const PASSWORDS = /** @type {Record<string, string>} */ ({ owner: 'owner has a long password', andrea: 'andrea has a long password', dad: 'dad has a long password here' })

/** A pool for status.js: one sync_status row per user, in memory. */
function memoryPool (/** @type {Record<number, number>} */ seqs) {
  /** @type {Record<number, number>} */
  const rows = { ...seqs }
  return {
    rows,
    /** @param {string} sql @param {any[]} [values] */
    async query (sql, values = []) {
      if (/INSERT INTO sync_status/.test(sql)) { const id = Number(values[8]); rows[id] = Math.max(rows[id] ?? 0, Number(values[4])); return { rows: [] } }
      if (/FROM sync_status/.test(sql)) { const id = Number(values[0]); return { rows: id in rows ? [{ trigger_seq: rows[id], last_trigger_error: null, last_trigger_error_seq: null }] : [] } }
      return { rows: [] }
    }
  }
}

/** The stand-in for scripts/refresh.mjs (see the header). `root` holds its evidence. */
function writeFakeRefresh (/** @type {string} */ root) {
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  const script = path.join(root, 'scripts', 'refresh.mjs')
  fs.writeFileSync(script, `import fs from 'node:fs'
import path from 'node:path'
const root = ${JSON.stringify(root)}
const seq = Number(process.argv[3])
const { HC_SITE_DIR: site, HC_DATA_DIR: data, HC_FILES_DIR: files, HC_BUILD_DIR: buildDir, INGEST_URL: url, INGEST_TOKEN: token } = process.env
const lock = path.join(root, 'running')
try { fs.mkdirSync(lock) } catch { fs.appendFileSync(path.join(root, 'events.log'), 'OVERLAP\\n'); process.exit(9) }
try {
  await new Promise((r) => setTimeout(r, 60))
  const auth = { authorization: 'Bearer ' + token }
  const manifest = await (await fetch(url + '/export/files', { headers: auth })).json()
  const who = await (await fetch(url + '/food/whoami', { headers: auth })).json()
  const write = await fetch(url + '/ingest/health-auto-export', { method: 'POST', headers: auth, body: '{}' })
  fs.mkdirSync(path.join(root, 'tokens'), { recursive: true })
  fs.writeFileSync(path.join(root, 'tokens', seq + '-' + path.basename(site) + '.txt'), token)
  const event = { site, data, files, buildDir, seq, manifest: manifest.files.map((f) => f.path), manifestSeq: manifest.site.processedSeq, who, ingestStatus: write.status, tokenIsEnv: token === ${JSON.stringify(ENV_TOKEN)} }
  fs.appendFileSync(path.join(root, 'events.log'), JSON.stringify(event) + '\\n')
  const prev = (() => { try { return JSON.parse(fs.readFileSync(path.join(site, 'status.json'), 'utf8')).processedSeq } catch { return 0 } })()
  fs.mkdirSync(site, { recursive: true })
  if (fs.existsSync(path.join(data, 'FAIL'))) {
    fs.writeFileSync(path.join(site, 'status.json'), JSON.stringify({ error: 'build', errorSeq: seq, processedSeq: prev, publishedAt: 'x' }))
    process.exitCode = 1
  } else {
    fs.writeFileSync(path.join(site, 'index.html'), '<html>' + fs.readFileSync(path.join(data, 'extract', 'weight.csv'), 'utf8') + '</html>')
    fs.writeFileSync(path.join(site, 'status.json'), JSON.stringify({ publishedAt: 'x', commit: 't', processedSeq: Math.max(prev, seq) }))
  }
} finally { fs.rmdirSync(lock) }
`)
  return script
}

async function setup () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-user-build-'))
  const base = { dataDir: path.join(dir, 'data'), filesDir: null, siteDir: path.join(dir, 'site') }
  for (const id of [1, 2, 3]) {
    const r = userRoots(base, id)
    fs.mkdirSync(path.join(r.dataDir, 'extract'), { recursive: true })
    fs.writeFileSync(path.join(r.dataDir, 'extract', 'weight.csv'), `weight of user ${id}\n`)
  }
  fs.writeFileSync(path.join(userRoots(base, 3).dataDir, 'FAIL'), '')
  const evidence = path.join(dir, 'evidence')
  fs.mkdirSync(evidence)
  const script = writeFakeRefresh(evidence)

  const store = memoryAuthStore()
  const auth = createAuthService({ store, log: () => {}, params: FAST_SCRYPT })
  await store.addUser('andrea')
  await store.addUser('dad')
  for (const name of ['owner', 'andrea', 'dad']) await auth.setPassword(name, PASSWORDS[name])
  // the port first (the children call back into this server), the handler once everything it needs exists
  const server = http.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  const url = `http://127.0.0.1:${port}`
  const pool = memoryPool({ 1: 41, 2: 7 })
  const defaultStatus = createSyncStatus({ pool: /** @type {any} */ (pool), userId: 1, stravaConfigured: false, log: () => {} })
  await defaultStatus.load()
  /** the owner's trigger exactly as server.js builds it: its writer is the builder's (set below) */
  /** @type {(seq: number) => Promise<void>} */
  let ownerWrite = async () => {}
  const defaultTrigger = createSyncTrigger({ runStrava: null, writeTrigger: (seq) => ownerWrite(seq), status: defaultStatus, log: () => {}, minTriggerIntervalMs: 0 })
  const runCredentials = createRunCredentials()
  /** @type {string[]} */
  const logs = []
  /** the users that exist: a test removes one to play scripts/user.js delete (another process) */
  const existing = new Set([1, 2, 3])
  const builds = createUserBuilds({
    userExists: async (id) => existing.has(id),
    pool: /** @type {any} */ (pool),
    defaultUserId: 1,
    defaultStatus,
    defaultTrigger,
    roots: { base, userRoots, userBuildDir, buildDirBase: path.join(dir, 'tmp', 'loop-build', 'personal') },
    runCredentials,
    port,
    spawnEnv: { PATH: process.env.PATH, HC_SITE_DIR: base.siteDir, HC_DATA_DIR: base.dataDir, INGEST_TOKEN: ENV_TOKEN, POSTGRES_PASSWORD: 'secret-db' },
    script,
    log: (l) => logs.push(l)
  })
  ownerWrite = (seq) => builds.builder?.writeTrigger(seq) ?? Promise.resolve()
  const identify = withRunCredential((req) => auth.identify(req), runCredentials)
  const checkBearer = createBearerCheck(ENV_TOKEN, { log: () => {}, resolveRunToken: runCredentials.resolve })
  const food = { handle: async (/** @type {import('node:http').IncomingMessage} */ req, /** @type {import('node:http').ServerResponse} */ res, /** @type {URL} */ url) => {
    if (url.pathname !== '/food/whoami') return false
    const who = await identify(req)
    writeJson(res, 200, who ? { userId: who.userId } : { userId: null })
    return true
  } }
  /** @type {string[]} */
  const ingested = []
  server.on('request', createHandler({
    token: ENV_TOKEN, checkBearer, maxBodyBytes: 1024, pool: /** @type {any} */ ({}), ping: async () => {},
    insertRawPayload: async (_p, userId) => { ingested.push(String(userId)); return { id: 1, received_at: 'x' } },
    syncStatus: { health: () => ({}) }, stravaEnabled: false, stravaSync: null,
    identify,
    authRoutes: createAuthRoutes({ auth, log: () => {}, addressLimit: 1000, usernameLimit: 1000 }),
    foodRoutes: food,
    filesExportRoutes: createFilesExportRoutes({ available: () => true, ...base, rootsFor: (id) => userRoots(base, id), checkBearer, log: () => {} }),
    syncRoutes: createSyncRoutes({ status: defaultStatus, statusFor: builds.statusFor, trigger: defaultTrigger, triggerFor: builds.triggerFor }),
    // exactly server.js's wiring: the session's identity, and the user's build asked through user-builds.js
    siteRoutes: createSiteRoutes({ identify: (req) => auth.identify(req), siteDir: base.siteDir, requestBuild: (userId) => { void builds.requestBuild(userId) }, log: () => {} }),
    handleExport: async () => {}, handleStravaExport: async () => {}, handleAthleteExport: async () => {}
  }))
  /** @param {string} username */
  const login = async (username) => {
    const r = await fetch(`${url}/auth/login`, { method: 'POST', headers: { 'x-hc-auth': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username, password: PASSWORDS[username] }) })
    assert.equal(r.status, 200)
    return /** @type {string} */ (r.headers.get('set-cookie')).split(';')[0]
  }
  const cookies = { owner: await login('owner'), andrea: await login('andrea'), dad: await login('dad') }
  const events = () => fs.existsSync(path.join(evidence, 'events.log')) ? fs.readFileSync(path.join(evidence, 'events.log'), 'utf8').trim().split('\n').filter(Boolean) : []
  return {
    dir, base, url, cookies, builds, pool, logs, ingested, events, evidence, runCredentials, existing,
    /** @param {string} who @param {string} p @param {string} [method] */
    call: (who, p, method = 'GET') => fetch(`${url}${p}`, { method, headers: { cookie: /** @type {any} */ (cookies)[who] } }),
    close: async () => { builds.builder?.stop(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }) }
  }
}

const readJson = (/** @type {string} */ f) => JSON.parse(fs.readFileSync(f, 'utf8'))
/** Waits for an OBSERVABLE condition, not a pause: the stand-in refresh has logged `events` runs (each run appends its line), then the
 * builder is idle (the child exited, its failure, if any, is recorded). Fails after 10 s instead of hanging. */
const settle = async (/** @type {Awaited<ReturnType<typeof setup>>} */ t, /** @type {number} */ events) => {
  const deadline = Date.now() + 10_000
  while (t.events().filter((l) => l !== 'OVERLAP').length < events) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${events} builds, saw ${t.events().length}`)
    await new Promise((r) => setTimeout(r, 5))
  }
  await t.builds.builder?.idle()
}

test('two users click: each builds ONLY their own site dir from ONLY their own data root, under their own sequence; nothing of the other is touched', async () => {
  const t = await setup()
  try {
    const r1 = await t.call('owner', '/sync', 'POST')
    assert.equal(r1.status, 202)
    assert.deepEqual(await r1.json(), { ok: true, seq: 42, coalesced: false, strava: 'disabled' })
    await settle(t, 1)
    assert.equal(fs.readFileSync(path.join(t.base.siteDir, 'index.html'), 'utf8'), '<html>weight of user 1\n</html>')
    assert.equal(readJson(path.join(t.base.siteDir, 'status.json')).processedSeq, 42)
    assert.equal(fs.existsSync(path.join(t.base.siteDir, 'users')), false, 'the owner\'s build creates nothing for anybody else')

    const r2 = await t.call('andrea', '/sync', 'POST')
    assert.equal(r2.status, 202)
    assert.deepEqual(await r2.json(), { ok: true, seq: 8, coalesced: false, strava: 'disabled' }, 'user 2\'s sequence is their own (stored 7), never the owner\'s 42')
    await settle(t, 2)
    const site2 = userRoots(t.base, 2).siteDir
    assert.equal(fs.readFileSync(path.join(site2, 'index.html'), 'utf8'), '<html>weight of user 2\n</html>')
    assert.equal(readJson(path.join(site2, 'status.json')).processedSeq, 8)
    assert.equal(fs.readFileSync(path.join(t.base.siteDir, 'index.html'), 'utf8'), '<html>weight of user 1\n</html>', 'user 1\'s page is untouched by user 2\'s build')
    assert.equal(readJson(path.join(t.base.siteDir, 'status.json')).processedSeq, 42)

    // GET /sync/status: each session reads its own sequence
    const s1 = /** @type {any} */ (await (await t.call('owner', '/sync/status')).json())
    const s2 = /** @type {any} */ (await (await t.call('andrea', '/sync/status')).json())
    assert.equal(s1.triggerSeq, 42)
    assert.equal(s2.triggerSeq, 8)
    assert.equal(s1.lastTriggerError, null)
    assert.equal(s2.lastTriggerError, null)
    assert.equal(t.pool.rows[2], 8)
    assert.equal(t.pool.rows[1], 42)

    // exactly the two builds, each with its own environment
    const [e1, e2] = t.events().map((l) => JSON.parse(l))
    assert.equal(t.events().length, 2)
    assert.deepEqual([e1.site, e1.data, e1.seq], [t.base.siteDir, t.base.dataDir, 42])
    assert.deepEqual([e2.site, e2.data, e2.files, e2.seq], [site2, userRoots(t.base, 2).dataDir, userRoots(t.base, 2).filesDir, 8])
    assert.equal(e2.buildDir, path.join(t.dir, 'tmp', 'loop-build', 'personal-users', '2'))
  } finally { await t.close() }
})

test('the child\'s calls back into the server act for ITS user: the owner\'s child and another user\'s both hold a run credential (read-only) that sees only their own files, and is refused once the child exited', async () => {
  const t = await setup()
  try {
    await t.call('owner', '/sync', 'POST')
    await settle(t, 1)
    await t.call('andrea', '/sync', 'POST')
    await settle(t, 2)
    const [e1, e2] = t.events().map((l) => JSON.parse(l))
    assert.equal(e1.tokenIsEnv, false, 'user 1\'s child holds a run credential, not the env token (which is no identity on /food and /journal once a password exists)')
    assert.equal(e1.who.userId, 1, '/food/whoami with the owner\'s run credential is user 1 (the install is login-required)')
    assert.equal(e1.ingestStatus, 401, 'and it cannot write either')
    assert.equal(e1.manifestSeq, 0, 'the owner\'s manifest, read before their own first publish')
    assert.deepEqual(e1.manifest, ['extract/weight.csv'])
    assert.equal(e2.tokenIsEnv, false)
    assert.equal(e2.who.userId, 2, '/food/whoami with the run credential is user 2, not user 1 (the install is login-required)')
    assert.equal(e2.manifestSeq, 0, 'user 2\'s manifest (their site had no status.json yet), not the owner\'s 42 published a moment ago')
    assert.deepEqual(e2.manifest, ['extract/weight.csv'], 'their own tree')
    assert.equal(e2.ingestStatus, 401, 'a run credential cannot write (ingest is a POST)')
    assert.deepEqual(t.ingested, [], 'no child ingested: a run credential cannot write')
    // after the child exited its credential is dead on every route
    const token = fs.readFileSync(path.join(t.evidence, 'tokens', '8-2.txt'), 'utf8')
    assert.match(token, /^hcr_/)
    assert.equal(t.runCredentials.size(), 0)
    const dead = await fetch(`${t.url}/export/files`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(dead.status, 401)
    const who = /** @type {any} */ (await (await fetch(`${t.url}/food/whoami`, { headers: { authorization: `Bearer ${token}` } })).json())
    assert.equal(who.userId, null, 'not signed in, and never open mode\'s user 1')
    // and no log line carries it
    assert.ok(t.logs.every((l) => !l.includes(token)))
  } finally { await t.close() }
})

test('everybody clicks at once: builds never overlap, each user is built once for their own seq, and one user\'s failing build leaves the others\' pages, statuses and sequences working', async () => {
  const t = await setup()
  try {
    const answers = await Promise.all([t.call('owner', '/sync', 'POST'), t.call('dad', '/sync', 'POST'), t.call('andrea', '/sync', 'POST')])
    assert.deepEqual(answers.map((a) => a.status), [202, 202, 202])
    await settle(t, 3)
    const events = t.events()
    assert.ok(!events.includes('OVERLAP'), 'two children never ran at the same time')
    assert.equal(events.length, 3)
    assert.deepEqual(events.map((l) => JSON.parse(l).seq).sort((a, b) => a - b), [1, 8, 42])
    // dad's build failed: their status says so, nobody else's does, and the others published
    const dad = /** @type {any} */ (await (await t.call('dad', '/sync/status')).json())
    assert.equal(dad.lastTriggerError, 'build')
    assert.equal(dad.lastTriggerErrorSeq, 1)
    assert.equal(dad.triggerSeq, 1)
    const siteDad = userRoots(t.base, 3).siteDir
    assert.equal(readJson(path.join(siteDad, 'status.json')).error, 'build')
    assert.equal(fs.existsSync(path.join(siteDad, 'index.html')), false)
    for (const [who, id, seq] of /** @type {[string, number, number][]} */ ([['owner', 1, 42], ['andrea', 2, 8]])) {
      const st = /** @type {any} */ (await (await t.call(who, '/sync/status')).json())
      assert.equal(st.lastTriggerError, null, who)
      assert.equal(st.triggerSeq, seq, who)
      assert.equal(readJson(path.join(userRoots(t.base, id).siteDir, 'status.json')).processedSeq, seq, who)
      assert.equal(fs.readFileSync(path.join(userRoots(t.base, id).siteDir, 'index.html'), 'utf8'), `<html>weight of user ${id}\n</html>`)
    }
    // a later click of dad is their own next number
    assert.equal((/** @type {any} */ (await (await t.call('dad', '/sync', 'POST')).json())).seq, 2)
    await settle(t, 3) // inside the one-write-per-minute window the click is only numbered (deferred): no fourth build starts here
  } finally { await t.close() }
})

test('a user who is not signed in, or whose cookie is another\'s, never triggers or reads anybody else\'s build', async () => {
  const t = await setup()
  try {
    const anon = await fetch(`${t.url}/sync`, { method: 'POST' })
    assert.equal(anon.status, 401)
    assert.equal((await fetch(`${t.url}/sync/status`)).status, 401)
    await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(t.events(), [])
    // a run credential cannot trigger a build (it is not a write)
    const run = t.runCredentials.issue(2)
    const withRun = await fetch(`${t.url}/sync`, { method: 'POST', headers: { authorization: `Bearer ${run.token}` } })
    assert.equal(withRun.status, 401)
    run.revoke()
    assert.deepEqual(t.events(), [])
  } finally { await t.close() }
})

test('a signed-in user whose page was never built: the page request answers "being prepared" and starts THEIR build once; when it ends the same request is served their own file', async () => {
  const t = await setup()
  try {
    /** @param {string} who @param {string} sitePath */
    const site = (who, sitePath) => fetch(`${t.url}/site`, { headers: { cookie: /** @type {any} */ (t.cookies)[who], 'x-hc-site': '1', 'x-hc-site-path': sitePath } })
    const first = await site('andrea', '/')
    assert.equal(first.status, 202)
    assert.equal(first.headers.get('x-accel-redirect'), null)
    assert.match(await first.text(), /being prepared/)
    // reloads while it builds ask for nothing more
    assert.equal((await site('andrea', '/')).status, 202)
    assert.equal((await site('andrea', '/index.html')).status, 202)
    await settle(t, 1)
    const site2 = userRoots(t.base, 2).siteDir
    assert.deepEqual(t.events().map((l) => JSON.parse(l).site), [site2], 'one build, user 2\'s')
    assert.equal(readJson(path.join(site2, 'status.json')).processedSeq, 7, 'at their own current sequence number')
    assert.equal(fs.readFileSync(path.join(site2, 'index.html'), 'utf8'), '<html>weight of user 2\n</html>')
    const served = await site('andrea', '/')
    assert.deepEqual([served.status, served.headers.get('x-accel-redirect')], [200, '/_user/users/2/index.html'])
    // nobody else's page was built or touched by it
    assert.equal(fs.existsSync(path.join(t.base.siteDir, 'index.html')), false)
    assert.equal(fs.existsSync(path.join(userRoots(t.base, 3).siteDir, 'index.html')), false)
  } finally { await t.close() }
})

test('requestBuild never rejects: a status that cannot be loaded and a log that throws are contained, and the build is still asked for', async () => {
  const t = await setup()
  try {
    const status = t.builds.statusFor(2)
    status.load = async () => { throw new Error('db down') }
    t.logs.push = () => { throw new Error('log sink closed') }
    await assert.doesNotReject(t.builds.requestBuild(2))
    await settle(t, 1)
    assert.deepEqual(t.events().map((l) => JSON.parse(l).site), [userRoots(t.base, 2).siteDir])
  } finally { await t.close() }
})

test('requestBuild: a builder.request that throws is logged as build_request_failed for that user and never rejects', async () => {
  const t = await setup()
  try {
    assert.ok(t.builds.builder)
    t.builds.builder.request = () => { throw new Error('queue exploded') }
    await assert.doesNotReject(t.builds.requestBuild(2))
    const failed = t.logs.map((l) => JSON.parse(l)).filter((l) => l.event === 'build_request_failed')
    assert.deepEqual(failed, [{ event: 'build_request_failed', user: 2, message: 'queue exploded' }])
    // and when the log itself throws as well
    t.logs.push = () => { throw new Error('log sink closed') }
    await assert.doesNotReject(t.builds.requestBuild(2))
  } finally { await t.close() }
})

test('a user deleted while their build waits or runs: the server leaves none of their folders behind, and everybody else\'s stay', async () => {
  const t = await setup()
  try {
    const two = userRoots(t.base, 2)
    const answers = await Promise.all([t.call('owner', '/sync', 'POST'), t.call('andrea', '/sync', 'POST')])
    assert.deepEqual(answers.map((a) => a.status), [202, 202])
    t.existing.delete(2) // scripts/user.js delete, from another process, while the builds are queued or running
    await t.builds.builder?.idle()
    // whichever way it went (skipped before it started, or cleaned after it ran), nothing of user 2 is on disk
    assert.equal(fs.existsSync(two.dataDir), false, 'the data folder')
    assert.equal(fs.existsSync(two.siteDir), false, 'the site folder')
    assert.ok(t.logs.some((l) => l.includes('build_skipped_user_gone') || l.includes('build_user_gone')), 'and the log says why')
    assert.ok(t.logs.some((l) => l.includes('build_user_folders_removed') && l.includes('"user":2')))
    // the owner's page was built as usual, and user 3's data is where it was
    assert.equal(fs.readFileSync(path.join(t.base.siteDir, 'index.html'), 'utf8'), '<html>weight of user 1\n</html>')
    assert.equal(fs.readFileSync(path.join(userRoots(t.base, 3).dataDir, 'extract', 'weight.csv'), 'utf8'), 'weight of user 3\n')
    assert.equal(fs.existsSync(path.join(t.base.dataDir, 'extract', 'weight.csv')), true)
  } finally { await t.close() }
})
