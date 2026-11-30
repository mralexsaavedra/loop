/**
 * T3, machine tokens per user, without a database: the token's shape and hash, how a Bearer token resolves to a user
 * (auth.js createBearerCheck + machine-tokens.js), the throttled last-used write, and the seam (tenancy.js). The same
 * rules on real rows are in test/pg/machine-token.pg.test.js; the routes in test/machine-routes.test.js.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createBearerCheck } from '../src/auth.js'
import { DEFAULT_USER_ID, machineUserId, setMachineUser, isInstallOwner } from '../src/tenancy.js'
import { newMachineToken, hashMachineToken, isMachineToken, createTokenResolver, withMachineToken, TOUCH_INTERVAL_MS } from '../src/machine-tokens.js'

const ENV = 'e'.repeat(64)
/** @typedef {import('node:http').IncomingMessage} Req */
/** @param {string | undefined} authorization @returns {Req} */
const req = (authorization, url = '/export/raw') => /** @type {Req} */ (/** @type {unknown} */ ({ url, headers: authorization === undefined ? {} : { authorization }, socket: { remoteAddress: '10.0.0.9' } }))

/** An in-memory token store with the contract of machine-token-db.js. */
function memoryTokenStore () {
  /** @type {{ id: number, userId: number, hash: string, lastUsedAt: Date | null, revokedAt: Date | null }[]} */
  const rows = []
  const calls = { find: 0, touch: 0 }
  return {
    rows,
    calls,
    /** @param {number} userId @param {string} token */
    seed (userId, token) { rows.push({ id: rows.length + 1, userId, hash: hashMachineToken(token).toString('hex'), lastUsedAt: null, revokedAt: null }); return rows.length },
    /** @param {Buffer} hash */
    async findActive (hash) {
      calls.find++
      const r = rows.find((x) => x.hash === hash.toString('hex') && x.revokedAt === null)
      return r ? { id: r.id, userId: r.userId, lastUsedAt: r.lastUsedAt } : null
    },
    /** @param {number} id @param {Date} now */
    async touch (id, now) { calls.touch++; const r = rows.find((x) => x.id === id); if (r) r.lastUsedAt = now }
  }
}

test('a machine token is 32 random bytes in an hct_ envelope; the stored form is the SHA-256 of the whole string', () => {
  const a = newMachineToken()
  const b = newMachineToken()
  assert.match(a, /^hct_[A-Za-z0-9_-]{43}$/)
  assert.notEqual(a, b)
  assert.ok(isMachineToken(a))
  assert.deepEqual(hashMachineToken(a), createHash('sha256').update(a, 'utf8').digest())
  assert.equal(hashMachineToken(a).length, 32)
  for (const bad of ['', 'hct_', `hct_${'a'.repeat(42)}`, `hct_${'a'.repeat(44)}`, `xxx_${'a'.repeat(43)}`, `hct_${'a'.repeat(42)}!`, ENV]) assert.equal(isMachineToken(bad), false, bad)
})

test('without a resolver the checker is the one it always was: synchronous, env token only, and it names user 1', () => {
  const check = createBearerCheck(ENV, { log: () => {} })
  const ok = req(`Bearer ${ENV}`)
  assert.equal(check(ok), true)
  assert.equal(machineUserId(ok), DEFAULT_USER_ID)
  assert.equal(check(req(`Bearer ${newMachineToken()}`)), false)
})

test('the env token is user 1 and never touches the database; a database token resolves to its own user', async () => {
  const store = memoryTokenStore()
  const token = newMachineToken()
  store.seed(2, token)
  const check = createBearerCheck(ENV, { log: () => {}, resolveToken: createTokenResolver({ store, log: () => {} }) })
  const env = req(`Bearer ${ENV}`)
  assert.equal(await check(env), true)
  assert.equal(machineUserId(env), 1)
  assert.equal(store.calls.find, 0, 'the env token costs no query')
  const mine = req(`bearer   ${token}  `)
  assert.equal(await check(mine), true)
  assert.equal(machineUserId(mine), 2)
  assert.equal(isInstallOwner(mine), false)
  assert.equal(isInstallOwner(env), true)
  // a user 1 database token is the owner too
  const own = newMachineToken()
  store.seed(1, own)
  const r = req(`Bearer ${own}`)
  assert.equal(await check(r), true)
  assert.equal(isInstallOwner(r), true)
})

test('unknown, malformed and revoked tokens fail like a wrong env token: false, and the same audit line shape (reason invalid / malformed / missing)', async () => {
  const store = memoryTokenStore()
  const revoked = newMachineToken()
  const id = store.seed(2, revoked)
  store.rows[id - 1].revokedAt = new Date()
  /** @type {any[]} */
  const lines = []
  const check = createBearerCheck(ENV, { log: (l) => lines.push(JSON.parse(l)), resolveToken: createTokenResolver({ store, log: () => {} }) })
  const unknown = newMachineToken()
  assert.equal(await check(req(`Bearer ${unknown}`)), false)
  assert.equal(await check(req(`Bearer ${revoked}`)), false)
  assert.equal(await check(req('Bearer not-a-token', '/ingest/health-auto-export')), false)
  assert.equal(await check(req(undefined)), false)
  assert.equal(await check(req(`Basic ${unknown}`)), false)
  assert.deepEqual(lines.map((l) => [l.event, l.path, l.reason, l.count]), [
    ['unauthorized', '/export/raw', 'invalid', 1],
    ['unauthorized', '/export/raw', 'invalid', 2],
    ['unauthorized', '/ingest/health-auto-export', 'invalid', 3],
    ['unauthorized', '/export/raw', 'missing', 4],
    ['unauthorized', '/export/raw', 'malformed', 5]
  ])
  assert.equal(store.calls.find, 2, 'a token that cannot be one never reaches the database')
  const logged = JSON.stringify(lines)
  for (const secret of [unknown, revoked, ENV, hashMachineToken(unknown).toString('hex')]) assert.ok(!logged.includes(secret))
})

test('revocation is immediate: the next request after the row is revoked fails (no lookup is cached)', async () => {
  const store = memoryTokenStore()
  const token = newMachineToken()
  const id = store.seed(2, token)
  const check = createBearerCheck(ENV, { log: () => {}, resolveToken: createTokenResolver({ store, log: () => {} }) })
  assert.equal(await check(req(`Bearer ${token}`)), true)
  store.rows[id - 1].revokedAt = new Date()
  assert.equal(await check(req(`Bearer ${token}`)), false)
})

test('last-used is written once per interval, not per request', async () => {
  const store = memoryTokenStore()
  const token = newMachineToken()
  store.seed(2, token)
  let t = Date.parse('2030-01-01T00:00:00Z')
  const resolve = createTokenResolver({ store, now: () => t, log: () => {} })
  for (let i = 0; i < 5; i++) assert.deepEqual(await resolve(token), { userId: 2 })
  assert.equal(store.calls.touch, 1, 'five requests, one write')
  assert.equal(store.rows[0].lastUsedAt?.toISOString(), '2030-01-01T00:00:00.000Z')
  t += TOUCH_INTERVAL_MS - 1
  await resolve(token)
  assert.equal(store.calls.touch, 1)
  t += 1
  await resolve(token)
  assert.equal(store.calls.touch, 2, 'due again after the interval')
})

test('a failing last-used write never fails the request and logs no secret; a failing lookup is an error, not a pass', async () => {
  const store = memoryTokenStore()
  const token = newMachineToken()
  store.seed(2, token)
  /** @type {string[]} */
  const lines = []
  const failingTouch = { ...store, touch: async () => { throw new Error('boom') } }
  assert.deepEqual(await createTokenResolver({ store: failingTouch, log: (l) => lines.push(l) })(token), { userId: 2 })
  assert.equal(lines.length, 1)
  assert.ok(!lines[0].includes(token))
  const failingFind = { ...store, findActive: async () => { throw new Error('db down') } }
  await assert.rejects(createTokenResolver({ store: failingFind, log: () => {} })(token), /db down/)
})

test('the seam fails closed: a request the bearer check never bound is an error, never user 1; setMachineUser binds it; every route that asks for the user answers 500 for such a request', async () => {
  const r = /** @type {any} */ ({ headers: {} })
  assert.throws(() => machineUserId(r), /bearer check/)
  assert.throws(() => isInstallOwner(r), /bearer check/)
  assert.throws(() => machineUserId(undefined), /bearer check/)
  setMachineUser(r, 3)
  assert.equal(machineUserId(r), 3)
  assert.throws(() => setMachineUser(r, 0), TypeError)
  // a route whose check forgot to bind (a stand-in that only says yes) is a 500 and acts for nobody
  const { createHandler } = await import('../src/server.js')
  const { createExportHandler } = await import('../src/export.js')
  const http = (await import('node:http')).default
  /** @type {unknown[]} */
  const queries = []
  const pool = /** @type {any} */ ({ query: async (/** @type {string} */ sql) => { queries.push(sql); return { rows: [] } } })
  const unbound = () => true
  const server = http.createServer(createHandler({
    token: 'x'.repeat(40), checkBearer: unbound, maxBodyBytes: 1000, pool, ping: async () => {},
    insertRawPayload: async () => { queries.push('insert'); return { id: 1, received_at: 'x' } },
    syncStatus: { health: () => ({}) }, stravaEnabled: false, stravaSync: null, identify: async () => ({ userId: 1 }),
    foodRoutes: { handle: async () => false }, syncRoutes: /** @type {any} */ ({}),
    handleExport: createExportHandler({ pool, token: 'x'.repeat(40), checkBearer: unbound, log: () => {} }),
    handleStravaExport: async () => {}, handleAthleteExport: async () => {}
  }))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const quiet = console.error
  console.error = () => {}
  try {
    const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
    assert.equal((await fetch(`${base}/export/raw?automation=a`)).status, 500)
    assert.equal((await fetch(`${base}/ingest/health-auto-export`, { method: 'POST', body: '{}' })).status, 500)
    assert.equal((await fetch(`${base}/sync/strava`, { method: 'POST' })).status, 500)
    assert.deepEqual(queries, [], 'nothing acted for the owner')
  } finally { console.error = quiet; server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) }
})

// ---- a machine token as a person's identity on the session routes (/food, /journal, /sync): the coach clone's calls ----

/** @param {string} [authorization] */
const reqWith = (authorization) => /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ ({ method: 'POST', headers: authorization === undefined ? {} : { authorization } }))

test('withMachineToken: a live machine token is its user, never the session\'s or open mode\'s; the login is not even asked', async () => {
  const token = newMachineToken()
  let asked = 0
  const identify = withMachineToken(async () => { asked++; return { userId: 1, username: 'owner', open: true } }, async (t) => (t === token ? { userId: 2 } : null))
  assert.deepEqual(await identify(reqWith(`Bearer ${token}`)), { userId: 2, username: null, open: false })
  assert.equal(asked, 0)
})

test('withMachineToken: an unknown, revoked or badly shaped hct_ token is "not signed in" (null) and never falls through to the login', async () => {
  let asked = 0
  let looked = 0
  const identify = withMachineToken(async () => { asked++; return { userId: 1, username: null, open: true } }, async () => { looked++; return null })
  assert.equal(await identify(reqWith(`Bearer ${newMachineToken()}`)), null)
  assert.equal(await identify(reqWith('Bearer hct_short')), null)
  assert.equal(await identify(reqWith('bearer   hct_')), null)
  assert.equal(asked, 0, 'open mode\'s user 1 is never the answer to a refused token')
  assert.equal(looked, 1, 'a badly shaped one is refused without a lookup')
})

test('withMachineToken: no bearer, the env token and a run credential go to the wrapped identify untouched', async () => {
  /** @type {(string | undefined)[]} */
  const seen = []
  const session = { userId: 1, username: 'owner', open: false }
  const identify = withMachineToken(async (req) => { seen.push(req.headers.authorization); return session }, async () => { throw new Error('never looked up') })
  for (const header of [undefined, 'Bearer env-token-value', `Bearer hcr_${'a'.repeat(43)}`, 'Basic abc']) assert.equal(await identify(reqWith(header)), session)
  assert.equal(seen.length, 4)
})

test('withMachineToken: a lookup that fails rejects (a 500), it is never a pass and never the login', async () => {
  let asked = 0
  const identify = withMachineToken(async () => { asked++; return { userId: 1, username: null, open: true } }, async () => { throw new Error('db down') })
  await assert.rejects(identify(reqWith(`Bearer ${newMachineToken()}`)), /db down/)
  assert.equal(asked, 0)
})
