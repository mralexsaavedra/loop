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

test('the timer\'s trailing catch: a due user\'s request that throws is logged as build_users_tick_failed and the next tick still runs; a log that throws as well stays contained (no unhandled rejection)', async () => {
  const { spawnRefresh } = fakeSpawner()
  /** @type {{ fn: () => void, ms: number }[]} */
  const intervals = []
  /** @type {string[]} */
  const lines = []
  let breakLog = false
  let blowUp = true
  const builder = createBuilder({
    spawnRefresh,
    // the request of a due user throws through its own log line (a broken log sink), which is how a request can throw at all
    log: (l) => { if (breakLog || (blowUp && l.includes('build_started'))) throw new Error('log sink closed'); lines.push(l) },
    setTimer: () => /** @type {NodeJS.Timeout} */ (/** @type {unknown} */ ({ unref () {} })),
    clearTimer: () => {},
    setRepeat: (fn, ms) => { intervals.push({ fn, ms }); return /** @type {NodeJS.Timeout} */ (/** @type {unknown} */ ({ unref () {} })) },
    clearRepeat: () => {}
  })
  /** @type {unknown[]} */
  const unhandled = []
  const onUnhandled = (/** @type {unknown} */ e) => { unhandled.push(e) }
  process.on('unhandledRejection', onUnhandled)
  try {
    let lookups = 0
    builder.startTimer({ intervalMs: 1000, dueUsers: async () => { lookups++; return [{ userId: 2, seq: 5 }] } })
    intervals[0].fn()
    await flush()
    assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ event: 'build_users_tick_failed', message: 'log sink closed' }])
    blowUp = false
    intervals[0].fn()
    await flush()
    assert.equal(lookups, 2, 'the failed tick released the next one')
    breakLog = true
    blowUp = true
    intervals[0].fn()
    await flush()
    assert.equal(lookups, 3)
    assert.deepEqual(unhandled, [], 'a log that throws inside the trailing catch is contained')
  } finally {
    process.off('unhandledRejection', onUnhandled)
    builder.stop()
  }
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

test('the child of user 1 gets the environment it got before (same keys and values) except INGEST_TOKEN, a read-only run credential of user 1 (named or not named: the owner is the default user), dead when the child exits; without a credential store it is exactly the old child', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'builder-u1-'))
  try {
    const script = fakeScript(root)
    const ENV_TOKEN = 'a'.repeat(64)
    const env = { PATH: process.env.PATH, HC_SITE_DIR: path.join(root, 'site'), HC_DATA_DIR: '/data', INGEST_TOKEN: ENV_TOKEN, POSTGRES_PASSWORD: 'secret-db', HC_FILES_DIR: '/files' }
    const creds = createRunCredentials()
    const before = createRefreshSpawner({ script, env, port: 9301, log: () => {} })
    const after = createRefreshSpawner({ script, env, port: 9301, log: () => {}, userEnv, credentials: creds, ownerId: 1 })
    writeFileSync(path.join(root, 'go'), '')
    assert.equal((await before(1).exited).code, 0)
    const a = JSON.parse(readFileSync(path.join(root, 'out-1.json'), 'utf8'))
    assert.equal(a.env.INGEST_TOKEN, ENV_TOKEN, 'no credential store: the env token, as before')
    rmSync(path.join(root, 'go'))
    const fakeReq = (/** @type {string} */ method) => /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ ({ method, headers: {} }))
    for (const [seq, named] of [[2, true], [3, false]]) {
      const run = named ? after(/** @type {number} */ (seq), 1) : after(/** @type {number} */ (seq))
      await waitFor(path.join(root, `out-${seq}.json`))
      const got = JSON.parse(readFileSync(path.join(root, `out-${seq}.json`), 'utf8'))
      assert.match(got.env.INGEST_TOKEN, /^hcr_/, `user 1's child (named ${named}) holds a run credential`)
      assert.deepEqual({ ...got.env, INGEST_TOKEN: null }, { ...a.env, INGEST_TOKEN: null }, 'everything else is what it was')
      assert.ok(!JSON.stringify(got.env).includes(ENV_TOKEN), 'the env token is not in the child')
      assert.equal(got.env.POSTGRES_PASSWORD, undefined)
      assert.deepEqual(creds.resolve(got.env.INGEST_TOKEN, fakeReq('GET')), { userId: 1 })
      assert.equal(creds.resolve(got.env.INGEST_TOKEN, fakeReq('POST')), null, 'read-only')
      assert.equal(creds.size(), 1)
      writeFileSync(path.join(root, 'go'), '')
      assert.equal((await run.exited).code, 0)
      rmSync(path.join(root, 'go'))
      assert.equal(creds.resolve(got.env.INGEST_TOKEN, fakeReq('GET')), null, 'dead when the child exited')
      assert.equal(creds.size(), 0)
    }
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

// the owner has ONE queue entry ----------------------------------------------------------------------------------

test('the owner\'s click (no user named) and the timer\'s tick (the owner\'s id) during a running owner build coalesce into ONE follow-up build on the highest seq', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  const builder = createBuilder({ spawnRefresh, ownerId: 1, log: () => {} })
  builder.request(5) // the click that starts the build
  builder.request(6) // another click
  builder.request(8, 1) // the timer's tick
  builder.request(7) // a click below the highest seq
  assert.deepEqual(runs.map((r) => r.seq), [5])
  runs[0].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => r.seq), [5, 8], 'one follow-up, for the highest seq')
  runs[1].finish(0)
  await builder.idle()
  assert.deepEqual(runs.map((r) => r.seq), [5, 8], 'and nothing more')
  // the same the other way round (the tick first), and writeTrigger is the owner's click
  builder.request(9, 1)
  await builder.writeTrigger(10)
  builder.request(11, 1)
  assert.deepEqual(runs.map((r) => r.seq), [5, 8, 9])
  runs[2].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => r.seq), [5, 8, 9, 11])
  runs[3].finish(0)
  await builder.idle()
  assert.equal(runs.length, 4)
})

// the timer never waits on the database for the owner -----------------------------------------------------------------

test('a lookup of the users that never settles never stops the owner\'s periodic build: the owner is built on this and every later tick, the timeout is logged once per tick, and the other users resume when the database answers', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {{ fn: () => void, ms: number, cleared: boolean }[]} */
  const timeouts = []
  /** @type {{ fn: () => void, ms: number }[]} */
  const intervals = []
  /** @type {string[]} */
  const lines = []
  const stub = /** @type {NodeJS.Timeout} */ (/** @type {unknown} */ ({ unref () {} }))
  const builder = createBuilder({
    spawnRefresh, ownerId: 1, log: (l) => lines.push(l),
    setTimer: (fn, ms) => { timeouts.push({ fn, ms, cleared: false }); return stub },
    clearTimer: () => {},
    setRepeat: (fn, ms) => { intervals.push({ fn, ms }); return stub },
    clearRepeat: () => {}
  })
  let seq = 10
  let lookups = 0
  /** @type {(() => void)[]} */
  const answers = []
  builder.startTimer({
    intervalMs: 3_600_000, bootDelayMs: 5000, lookupTimeoutMs: 1234,
    currentSeq: () => seq,
    dueUsers: () => { lookups++; return new Promise((resolve) => { answers.push(() => resolve([{ userId: 1, seq: 99 }, { userId: 2, seq: 4 }])) }) }
  })
  const timeoutOf = () => timeouts.filter((t) => t.ms === 1234)
  intervals[0].fn() // tick 1: the lookup never settles
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[1, 10]], 'the owner is requested before, and without, the lookup')
  assert.equal(lookups, 1)
  intervals[0].fn() // a tick while the lookup is pending: the owner still coalesces, no second lookup
  assert.equal(lookups, 1)
  runs[0].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[1, 10], [1, 10]], 'the second tick\'s request ran as a follow-up')
  runs[1].finish(0)
  await builder.idle()
  timeoutOf()[0].fn() // the deadline of tick 1 passes
  await flush()
  assert.equal(lines.filter((l) => l.includes('build_users_timeout')).length, 1)
  seq = 11
  intervals[0].fn() // tick 3: the lookup is asked again, the owner is built
  await flush()
  assert.equal(lookups, 2, 'the flag was released by the timeout')
  assert.deepEqual(runs.map((r) => r.seq).slice(2), [11])
  timeoutOf()[1].fn() // tick 3's lookup never settles either
  await flush()
  assert.equal(lines.filter((l) => l.includes('build_users_timeout')).length, 2, 'once per tick')
  answers[0]() // tick 1's lookup finally answers: too late, dropped
  await flush()
  assert.deepEqual(runs.map((r) => r.userId), [1, 1, 1], 'a late answer requests nobody')
  runs[2].finish(0)
  await builder.idle()
  seq = 12
  intervals[0].fn() // tick 4: the database is back
  await flush()
  answers[2]()
  await flush()
  runs[3].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]).slice(3), [[1, 12], [2, 4]], 'the owner once (the lookup\'s own answer for the owner is ignored), then user 2')
  runs[4].finish(0)
  await builder.idle()
})

// the owner's log lines are what they always were ------------------------------------------------------------------

test('build_spawn_failed of the real spawner names a user other than the owner and never the owner (the owner\'s lines are what they were before)', async () => {
  const creds = createRunCredentials()
  /** @type {string[]} */
  const lines = []
  const spawnRefresh = createRefreshSpawner({ script: '/nonexistent/refresh.mjs', nodePath: '/nonexistent/node', env: {}, log: (l) => lines.push(l), userEnv, credentials: creds, ownerId: 1 })
  assert.deepEqual(await spawnRefresh(5, 1).exited, { code: null, signal: null })
  assert.deepEqual(await spawnRefresh(6).exited, { code: null, signal: null })
  assert.deepEqual(await spawnRefresh(7, 2).exited, { code: null, signal: null })
  const events = lines.map((l) => JSON.parse(l))
  assert.deepEqual(events.map((e) => [e.event, e.seq, e.user]), [['build_spawn_failed', 5, undefined], ['build_spawn_failed', 6, undefined], ['build_spawn_failed', 7, 2]])
  assert.equal(creds.size(), 0)
})

test('a log that throws while the timer reports a failed lookup is never an unhandled rejection, and the next tick still runs', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {{ fn: () => void, ms: number }[]} */
  const intervals = []
  /** @type {unknown[]} */
  const unhandled = []
  const onUnhandled = (/** @type {unknown} */ err) => { unhandled.push(err) }
  process.on('unhandledRejection', onUnhandled)
  try {
    let fail = true
    const builder = createBuilder({
      spawnRefresh,
      log: (l) => { if (l.includes('build_users_failed')) throw new Error('log sink closed') },
      setTimer: () => /** @type {NodeJS.Timeout} */ (/** @type {unknown} */ ({ unref () {} })),
      clearTimer: () => {},
      setRepeat: (fn, ms) => { intervals.push({ fn, ms }); return /** @type {NodeJS.Timeout} */ (/** @type {unknown} */ ({ unref () {} })) },
      clearRepeat: () => {}
    })
    builder.startTimer({ intervalMs: 3_600_000, dueUsers: async () => { if (fail) throw new Error('db down'); return [{ userId: 2, seq: 3 }] } })
    intervals[0].fn()
    await flush()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
    fail = false
    intervals[0].fn()
    await flush()
    assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[2, 3]], 'the next tick works')
    runs[0].finish(0)
    await builder.idle()
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

// ---- a user deleted while their build waits or runs (user.js delete is another process) ----

/** @param {Set<number>} existing */
function goneHarness (existing) {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {string[]} */ const lines = []
  /** @type {number[]} */ const cleaned = []
  /** @type {number[]} */ const asked = []
  const builder = createBuilder({
    spawnRefresh, ownerId: 1, log: (l) => lines.push(l),
    userExists: async (id) => { asked.push(id); return existing.has(id) },
    onUserGone: async (id) => { cleaned.push(id) }
  })
  return { runs, builder, lines, cleaned, asked }
}

test('a queued build of a user who was deleted meanwhile is never started, their leftovers are cleaned, and the queue goes on', async () => {
  const existing = new Set([1, 2, 3])
  const h = goneHarness(existing)
  h.builder.request(10, 1)
  h.builder.request(5, 2)
  h.builder.request(7, 3)
  existing.delete(2) // user.js delete ran while the owner's build was running
  h.runs[0].finish(0)
  await flush()
  assert.deepEqual(h.runs.map((r) => [r.userId, r.seq]), [[1, 10], [3, 7]], 'user 2 is skipped, user 3 runs')
  assert.deepEqual(h.cleaned, [2])
  assert.ok(h.lines.some((l) => l.includes('build_skipped_user_gone') && l.includes('"user":2')))
  h.runs[1].finish(0)
  await h.builder.idle()
})

test('a build that finishes for a user deleted while it ran leaves nothing behind: the cleanup runs before the next build starts', async () => {
  const existing = new Set([1, 2, 3])
  const h = goneHarness(existing)
  h.builder.request(5, 2)
  h.builder.request(7, 3)
  existing.delete(2)
  h.runs[0].finish(0)
  await flush()
  assert.deepEqual(h.cleaned, [2])
  assert.deepEqual(h.runs.map((r) => r.userId), [2, 3])
  assert.ok(h.lines.some((l) => l.includes('build_user_gone') && l.includes('"user":2')))
  h.runs[1].finish(0)
  await h.builder.idle()
  assert.deepEqual(h.cleaned, [2], 'user 3 exists: nothing of theirs is touched')
})

test('the owner is never looked up or cleaned, and a lookup that fails changes nothing: the build runs and nothing is removed', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {number[]} */ const cleaned = []
  /** @type {(number | undefined)[]} */ const asked = []
  /** @type {string[]} */ const lines = []
  const builder = createBuilder({
    spawnRefresh, ownerId: 1, log: (l) => lines.push(l),
    userExists: async (id) => { asked.push(id); throw new Error('db down') },
    onUserGone: async (id) => { cleaned.push(id) }
  })
  builder.request(10) // the owner, no id named
  builder.request(11, 1)
  builder.request(5, 2)
  runs[0].finish(0)
  await flush()
  runs[1].finish(0)
  await flush()
  assert.deepEqual(runs.map((r) => [r.userId, r.seq]), [[1, 10], [1, 11], [2, 5]])
  runs[2].finish(0)
  await builder.idle()
  assert.deepEqual(cleaned, [])
  assert.ok(asked.every((id) => id === 2), 'only the other user is ever asked about')
  assert.ok(lines.some((l) => l.includes('build_user_lookup_failed')))
})

test('while the builder is asking whether a queued user still exists, a new request waits its turn: never two children', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {((v: boolean) => void)[]} */ const answers = []
  const builder = createBuilder({ spawnRefresh, ownerId: 1, log: () => {}, userExists: () => new Promise((resolve) => { answers.push(resolve) }), onUserGone: async () => {} })
  builder.request(10, 1)
  builder.request(5, 2)
  runs[0].finish(0)
  await flush()
  assert.equal(runs.length, 1, 'user 2 is not started before the answer')
  builder.request(7, 3) // arrives during the lookup
  await flush()
  assert.equal(runs.length, 1, 'and neither is anybody else')
  answers[0](true)
  await flush()
  assert.deepEqual(runs.map((r) => r.userId), [1, 2])
  runs[1].finish(0)
  await flush()
  answers[1](true) // user 2's own "still there?" after its build
  await flush()
  answers[2](true) // user 3 before it starts
  await flush()
  assert.deepEqual(runs.map((r) => r.userId), [1, 2, 3])
  runs[2].finish(0)
  await flush()
  answers[3](true)
  await builder.idle()
})

test('stop() during the "does this user still exist?" lookup: no build starts and no folder is removed afterwards', async () => {
  const { runs, spawnRefresh } = fakeSpawner()
  /** @type {((v: boolean) => void)[]} */ const answers = []
  /** @type {number[]} */ const cleaned = []
  const builder = createBuilder({ spawnRefresh, ownerId: 1, log: () => {}, userExists: () => new Promise((resolve) => { answers.push(resolve) }), onUserGone: async (id) => { cleaned.push(id) } })
  builder.request(10, 1)
  builder.request(5, 2)
  runs[0].finish(0)
  await flush()
  assert.equal(answers.length, 1, 'the lookup for user 2 is pending')
  builder.stop()
  answers[0](false) // the user is gone, but the server is shutting down
  await flush()
  assert.equal(runs.length, 1)
  assert.deepEqual(cleaned, [], 'nothing is deleted during a shutdown')
})
