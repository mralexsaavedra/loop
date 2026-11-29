// The per-user builder (builder.js): one refresh child per user, serialised across users, each user's requests
// coalescing on their own, one user's failure never touching another, and the child's per-user environment.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createBuilder, createRefreshSpawner } from '../src/builder.js'
import { createRunCredentials } from '../src/run-credentials.js'
import { userRoots, userBuildDir } from '../../../lib/user-paths.mjs'

/** @typedef {import('../src/builder.js').Exit} Exit @typedef {import('node:child_process').ChildProcess} ChildProcess */
/** @typedef {(code?: number | null, signal?: NodeJS.Signals | null) => void} Finish */

function fakeSpawner () {
  /** @type {{ seq: number, userId: number | undefined, finish: Finish, child: { exitCode: null, signalCode: null, killed: string[], kill: (sig: string) => void } }[]} */
  const runs = []
  /** @param {number} seq @param {number} [userId] */
  function spawnRefresh (seq, userId) {
    let finish = /** @type {Finish} */ (/** @type {unknown} */ (undefined))
    /** @type {Promise<Exit>} */
    const exited = new Promise((resolve) => { finish = (code = 0, signal = null) => resolve({ code, signal }) })
    const child = { exitCode: /** @type {null} */ (null), signalCode: /** @type {null} */ (null), killed: /** @type {string[]} */ ([]), kill (/** @type {string} */ sig) { this.killed.push(sig) } }
    runs.push({ seq, userId, finish, child })
    return { child: /** @type {ChildProcess} */ (/** @type {unknown} */ (child)), exited }
  }
  return { runs, spawnRefresh }
}
const tick = () => new Promise((resolve) => setImmediate(resolve))
const flush = async () => { for (let i = 0; i < 5; i++) await tick() }

test('two users: builds are serialised (never two children), in the order the users asked, each for its own seq', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  const builder = createBuilder({ spawnRefresh, log: () => {} })
  builder.request(10, 1)
  builder.request(20, 2)
  builder.request(30, 3)
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[1, 10]], 'only one child at a time')
  runs[0].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[1, 10], [2, 20]])
  runs[1].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[1, 10], [2, 20], [3, 30]])
  runs[2].finish(0)
  await builder.idle()
})

test('requests of ONE user coalesce on their highest seq; another user\'s queue entry is not touched', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  const builder = createBuilder({ spawnRefresh, log: () => {} })
  builder.request(1, 1)
  builder.request(5, 2)
  builder.request(7, 2)
  builder.request(6, 2)
  builder.request(2, 1) // user 1's click during their own build: a follow-up behind user 2's entry
  assert.equal(runs.length, 1)
  runs[0].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[1, 1], [2, 7]])
  runs[1].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[1, 1], [2, 7], [1, 2]], 'user 1\'s follow-up comes after user 2 asked first: nobody is starved')
  runs[2].finish(0)
  await builder.idle()
})

test('a user that keeps asking never starves the others: their follow-up goes to the back of the line', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  const builder = createBuilder({ spawnRefresh, log: () => {} })
  builder.request(1, 1)
  builder.request(1, 2)
  for (let i = 2; i < 6; i++) {
    builder.request(i, 1)
    runs[runs.length - 1].finish(0)
    await flush()
  }
  assert.ok(runs.some((r) => r.userId === 2), 'user 2 ran while user 1 kept clicking')
  assert.ok(runs.findIndex((r) => r.userId === 2) <= 1, `user 2 ran right after the first build: ${JSON.stringify(runs.map((r) => r.userId))}`)
  for (const r of runs) r.finish(0)
  await builder.idle()
})

test('a failing or unstartable build of one user is reported for THAT user only, and the next user still runs', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {[number, number | undefined][]} */
  const failed = []
  const builder = createBuilder({ spawnRefresh, onFailure: async (seq, userId) => { failed.push([seq, userId]) }, log: () => {} })
  builder.request(1, 1)
  builder.request(2, 2)
  builder.request(3, 3)
  runs[0].finish(0)
  await flush()
  runs[1].finish(1) // user 2 fails
  await flush()
  runs[2].finish(0)
  await builder.idle()
  assert.deepEqual(failed, [[2, 2]])

  // a spawn that throws for user 2 is that user's failure; user 3 behind it still runs
  /** @type {number[]} */
  const ran = []
  /** @type {[number, number | undefined][]} */
  const failed2 = []
  const b2 = createBuilder({
    spawnRefresh: (seq, userId) => { if (userId === 2) throw new Error('EAGAIN'); ran.push(/** @type {number} */ (userId)); return { child: null, exited: Promise.resolve({ code: 0, signal: null }) } },
    onFailure: async (seq, userId) => { failed2.push([seq, userId]) },
    log: () => {}
  })
  b2.request(1, 2)
  b2.request(1, 3)
  await b2.idle()
  assert.deepEqual(failed2, [[1, 2]])
  assert.deepEqual(ran, [3])
})

test('onFailure that throws never stops the queue', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {string[]} */
  const lines = []
  const builder = createBuilder({ spawnRefresh, onFailure: async () => { throw new Error('db down') }, log: (l) => lines.push(l) })
  builder.request(1, 1)
  builder.request(1, 2)
  runs[0].finish(1)
  await flush()
  assert.equal(runs.length, 2)
  runs[1].finish(0)
  await builder.idle()
  assert.ok(lines.some((l) => l.includes('build_status_failed')))
})

test('log lines name the user and carry no secret', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {any[]} */
  const lines = []
  const builder = createBuilder({ spawnRefresh, log: (l) => lines.push(JSON.parse(l)) })
  builder.request(4, 2)
  builder.request(5, 3)
  runs[0].finish(0)
  await flush()
  runs[1].finish(0)
  await builder.idle()
  assert.deepEqual(lines.filter((l) => l.event === 'build_started').map((l) => [l.user, l.seq]), [[2, 4], [3, 5]])
  assert.deepEqual(lines.filter((l) => l.event === 'build_queued').map((l) => [l.user, l.seq]), [[3, 5]])
})

test('the owner\'s log lines carry no user field (a single-user install logs what it always did); every other user\'s do', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {any[]} */
  const lines = []
  const builder = createBuilder({ spawnRefresh, ownerId: 1, log: (l) => lines.push(JSON.parse(l)) })
  builder.request(4, 1)
  builder.request(5, 2)
  builder.request(6, 1)
  runs[0].finish(1)
  await flush()
  runs[1].finish(0)
  await flush()
  runs[2].finish(0)
  await builder.idle()
  const own = lines.filter((l) => l.seq === 4 || l.seq === 6)
  assert.ok(own.length >= 4 && own.every((l) => !('user' in l)), JSON.stringify(own))
  assert.ok(lines.filter((l) => l.seq === 5).every((l) => l.user === 2))
})

test('stop: the running child of any user gets SIGTERM and nothing queued (any user) runs afterwards', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  const builder = createBuilder({ spawnRefresh, log: () => {} })
  builder.request(1, 2)
  builder.request(1, 3)
  builder.stop()
  assert.deepEqual(runs[0].child.killed, ['SIGTERM'])
  builder.request(2, 4)
  runs[0].finish(null, 'SIGTERM')
  await builder.idle()
  assert.deepEqual(runs.map((r) => r.userId), [2])
})

test('writeTriggerFor(userId) is the trigger writer of that user', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  const builder = createBuilder({ spawnRefresh, log: () => {} })
  await builder.writeTriggerFor(2)(9)
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[2, 9]])
  runs[0].finish(0)
  await builder.idle()
})

test('the timer asks for the due users on every tick (boot and interval) and requests each at its own seq; a failing lookup is logged and the next tick still runs', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {{ fn: () => void, ms: number }[]} */
  const timeouts = []
  /** @type {{ fn: () => void, ms: number }[]} */
  const intervals = []
  /** @type {string[]} */
  const lines = []
  const builder = createBuilder({
    spawnRefresh,
    log: (l) => lines.push(l),
    setTimer: (fn, ms) => { timeouts.push({ fn, ms }); return /** @type {NodeJS.Timeout} */ (/** @type {unknown} */ ({ unref () {} })) },
    clearTimer: () => {},
    setRepeat: (fn, ms) => { intervals.push({ fn, ms }); return /** @type {NodeJS.Timeout} */ (/** @type {unknown} */ ({ unref () {} })) },
    clearRepeat: () => {}
  })
  let fail = false
  builder.startTimer({
    intervalMs: 3_600_000,
    bootDelayMs: 5000,
    dueUsers: async () => { if (fail) throw new Error('db down'); return [{ userId: 1, seq: 12 }, { userId: 2, seq: 3 }] }
  })
  assert.equal(timeouts[0].ms, 5000)
  assert.equal(intervals[0].ms, 3_600_000)
  timeouts[0].fn()
  await flush()
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[1, 12]])
  runs[0].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[1, 12], [2, 3]])
  runs[1].finish(0)
  await builder.idle()
  fail = true
  intervals[0].fn()
  await flush()
  assert.ok(lines.some((l) => l.includes('build_users_failed')))
  assert.equal(runs.length, 2)
  fail = false
  intervals[0].fn()
  await flush()
  assert.equal(runs.length, 3, 'the next tick works')
  runs[2].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]).slice(2), [[1, 12], [2, 3]])
  runs[3].finish(0)
  await builder.idle()
})

test('a tick that arrives while the previous lookup is still running is skipped, not stacked', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {{ fn: () => void, ms: number }[]} */
  const intervals = []
  const builder = createBuilder({ spawnRefresh, log: () => {}, setTimer: () => /** @type {NodeJS.Timeout} */ (/** @type {unknown} */ ({ unref () {} })), clearTimer: () => {}, setRepeat: (fn, ms) => { intervals.push({ fn, ms }); return /** @type {NodeJS.Timeout} */ (/** @type {unknown} */ ({ unref () {} })) }, clearRepeat: () => {} })
  let calls = 0
  /** @type {() => void} */
  let release = () => {}
  builder.startTimer({ intervalMs: 1000, dueUsers: () => { calls++; return new Promise((resolve) => { release = () => resolve([{ userId: 2, seq: 1 }]) }) } })
  intervals[0].fn()
  intervals[0].fn()
  assert.equal(calls, 1)
  release()
  await flush()
  assert.equal(runs.length, 1)
  runs[0].finish(0)
  await builder.idle()
})

// the real spawner ------------------------------------------------------------------------------------------------

/** A fake refresh script: records its argv and environment, then waits for `go` to exist. */
function fakeScript (/** @type {string} */ root) {
  mkdirSync(path.join(root, 'scripts'), { recursive: true })
  const script = path.join(root, 'scripts', 'refresh.mjs')
  writeFileSync(script, `import fs from 'node:fs'
const dir = process.env.HC_SITE_DIR
fs.mkdirSync(dir, { recursive: true })
fs.writeFileSync(${JSON.stringify(path.join(root, 'out-'))} + process.argv[3] + '.json', JSON.stringify({ argv: process.argv.slice(2), env: process.env }))
while (!fs.existsSync(${JSON.stringify(path.join(root, 'go'))})) await new Promise((r) => setTimeout(r, 10))
`)
  return script
}
const waitFor = async (/** @type {string} */ file) => { for (let i = 0; i < 500 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(existsSync(file), file) }

const BASE = { dataDir: '/srv/data', filesDir: '/srv/files', siteDir: '/srv/site' }
/** What server.js hands the spawner: user 1 = null (unchanged), others = their roots + build dir. @param {number} userId */
const userEnv = (userId) => {
  if (userId === 1) return null
  const r = userRoots(BASE, userId)
  return { HC_DATA_DIR: r.dataDir, HC_FILES_DIR: /** @type {string} */ (r.filesDir), HC_SITE_DIR: r.siteDir, HC_BUILD_DIR: userBuildDir('/tmp/loop-build/personal', userId) }
}

test('the child of user 1 gets exactly the environment it got before (same keys and values, the env token), with or without the per-user machinery', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'builder-u1-'))
  try {
    const script = fakeScript(root)
    const env = { PATH: process.env.PATH, HC_SITE_DIR: path.join(root, 'site'), HC_DATA_DIR: '/data', INGEST_TOKEN: 'a'.repeat(64), POSTGRES_PASSWORD: 'secret-db', HC_FILES_DIR: '/files' }
    const creds = createRunCredentials()
    const before = createRefreshSpawner({ script, env, port: 9301, log: () => {} })
    const after = createRefreshSpawner({ script, env, port: 9301, log: () => {}, userEnv, credentials: creds })
    writeFileSync(path.join(root, 'go'), '')
    assert.equal((await before(1).exited).code, 0)
    const a = JSON.parse(readFileSync(path.join(root, 'out-1.json'), 'utf8'))
    assert.equal((await after(1, 1).exited).code, 0)
    const b = JSON.parse(readFileSync(path.join(root, 'out-1.json'), 'utf8'))
    assert.deepEqual(b, a)
    assert.equal(b.env.INGEST_TOKEN, 'a'.repeat(64))
    assert.equal(b.env.HC_DATA_DIR, '/data')
    assert.equal(b.env.POSTGRES_PASSWORD, undefined)
    assert.equal(creds.size(), 0, 'no credential is minted for user 1')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('the child of user N: its own data root, files folder, site and build dir, a run credential instead of the env token, no secret it did not have before; the credential lives exactly as long as the child', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'builder-un-'))
  try {
    const script = fakeScript(root)
    const ENV_TOKEN = 'a'.repeat(64)
    const env = { PATH: process.env.PATH, HC_SITE_DIR: path.join(root, 'site'), HC_DATA_DIR: '/srv/data', HC_FILES_DIR: '/srv/files', INGEST_TOKEN: ENV_TOKEN, POSTGRES_PASSWORD: 'secret-db', STRAVA_CLIENT_SECRET: 'secret-strava', DATABASE_URL: 'postgres://u:p@h/d' }
    const creds = createRunCredentials()
    /** @type {string[]} */
    const lines = []
    const spawnRefresh = createRefreshSpawner({ script, env, port: 9302, log: (l) => lines.push(l), userEnv: (id) => ({ ...(/** @type {Record<string, string>} */ (userEnv(id))), HC_SITE_DIR: path.join(root, 'site', 'users', String(id)) }), credentials: creds })
    const { exited } = spawnRefresh(7, 2)
    await waitFor(path.join(root, 'out-7.json'))
    const got = JSON.parse(readFileSync(path.join(root, 'out-7.json'), 'utf8'))
    assert.deepEqual(got.argv, ['--seq', '7', '--wait-lock'])
    assert.equal(got.env.HC_DATA_DIR, path.join('/srv/data', 'users', '2'))
    assert.equal(got.env.HC_FILES_DIR, path.join('/srv/files', 'users', '2'))
    assert.equal(got.env.HC_SITE_DIR, path.join(root, 'site', 'users', '2'))
    assert.equal(got.env.HC_BUILD_DIR, path.join('/tmp/loop-build', 'personal-users', '2'))
    assert.equal(got.env.INGEST_URL, 'http://127.0.0.1:9302')
    assert.match(got.env.INGEST_TOKEN, /^hcr_/)
    assert.notEqual(got.env.INGEST_TOKEN, ENV_TOKEN)
    assert.ok(!JSON.stringify(got.env).includes(ENV_TOKEN), 'user 1\'s token is nowhere in user 2\'s child')
    for (const k of ['POSTGRES_PASSWORD', 'STRAVA_CLIENT_SECRET', 'DATABASE_URL']) assert.equal(got.env[k], undefined, k)
    // alive while the child runs, for user 2 only
    const fakeReq = /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ ({ method: 'GET', headers: {} }))
    assert.deepEqual(creds.resolve(got.env.INGEST_TOKEN, fakeReq), { userId: 2 })
    writeFileSync(path.join(root, 'go'), '')
    assert.equal((await exited).code, 0)
    assert.equal(creds.resolve(got.env.INGEST_TOKEN, fakeReq), null, 'dead when the child exited')
    assert.equal(creds.size(), 0)
    assert.ok(lines.every((l) => !l.includes('hcr_')), 'no log line carries it')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a child that cannot start still gives its credential back; a user with per-user roots but no credential store never starts a child on the env token', async () => {
  const creds = createRunCredentials()
  const missing = createRefreshSpawner({ script: '/nonexistent/refresh.mjs', nodePath: '/nonexistent/node', env: { INGEST_TOKEN: 'a'.repeat(64) }, log: () => {}, userEnv, credentials: creds })
  assert.deepEqual(await missing(1, 2).exited, { code: null, signal: null })
  assert.equal(creds.size(), 0)
  const noCreds = createRefreshSpawner({ script: '/nonexistent/refresh.mjs', env: { INGEST_TOKEN: 'a'.repeat(64) }, log: () => {}, userEnv })
  assert.throws(() => noCreds(1, 2), /credential/)
})
