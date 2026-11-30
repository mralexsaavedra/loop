/**
 * T5: the providers per user (src/provider-sync.js) with an in-memory credential store, a recording pool and a fake
 * fetch: which credentials a user's sync runs with (their own row wins; the env is the OWNER's only; a non-owner never
 * falls back to it), one sync object per user rebuilt when their row changes, two users each hitting the provider with their
 * OWN credentials, and the one scheduler per provider (sequential, one failure never stops the next, stoppable). The same over
 * real rows is in test/pg/provider-credential.pg.test.js.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createProviderSyncs, createRegistry, startProviderLoop, startStravaLoop, startGarminLoop } from '../src/provider-sync.js'
import { TOKEN_PATH, ACTIVITIES_PATH } from '../src/garmin.js'
import { classifyStravaError } from '../src/strava.js'

const quiet = () => {}
const OWNER_ENV = { STRAVA_CLIENT_ID: 'env-id', STRAVA_CLIENT_SECRET: 'env-secret', STRAVA_REFRESH_TOKEN: 'env-refresh', GARMIN_API_KEY: 'env-garmin-key', GARMIN_API_KEY_EXPIRES: '2031-06-30', GARMIN_BASE_URL: 'https://garmin.test' }
const ENV_GARMIN_ONLY = { GARMIN_API_KEY: 'env-garmin-key', GARMIN_BASE_URL: 'https://garmin.test' }

/** In-memory stand-in for provider-credentials-db.js (same contract). */
function memoryStore () {
  /** @type {Map<string, any>} */
  const rows = new Map()
  let n = 0
  const key = (/** @type {number} */ u, /** @type {string} */ p) => `${u}:${p}`
  return {
    rows,
    calls: { get: 0 },
    /** @param {number} u @param {'strava' | 'garmin'} p */
    async get (u, p) { this.calls.get++; const r = rows.get(key(u, p)); return r ? { ...r } : null },
    /** @param {number} u @param {{ clientId: string, clientSecret: string }} c */
    setStrava (u, c) { rows.set(key(u, 'strava'), { user: u, provider: 'strava', ...c, version: `v${++n}` }) },
    /** @param {number} u @param {{ apiKey: string, expires?: string | null }} c */
    setGarmin (u, c) { rows.set(key(u, 'garmin'), { user: u, provider: 'garmin', apiKey: c.apiKey, expires: c.expires ?? null, version: `v${++n}` }) },
    /** @param {number} u @param {'strava' | 'garmin'} p */
    drop (u, p) { rows.delete(key(u, p)) },
    /** @param {'strava' | 'garmin'} p */
    async listUsers (p) { return [...rows.values()].filter((r) => r.provider === p).map((r) => r.user).sort((a, b) => a - b) }
  }
}

/** A pool that answers the sync's queries with nothing stored, except each user's rotated Strava refresh token; every statement is recorded.
 * @param {Record<number, string>} [tokens] */
function recordingPool (tokens = {}) {
  /** @type {{ sql: string, values: readonly unknown[] }[]} */
  const queries = []
  /** @param {string} sql @param {readonly unknown[]} [values] */
  const query = async (sql, values = []) => {
    queries.push({ sql, values })
    if (/FROM strava_token/.test(sql)) {
      const token = tokens[/** @type {number} */ (values[0])]
      return { rows: token ? [{ refresh_token: token }] : [] }
    }
    return { rows: [] }
  }
  return { queries, query, connect: async () => ({ query, release () {} }) }
}

/** Polls until `cond()` holds (a scheduler's first walk runs in the background); fails the test after 3 s. @param {() => boolean} cond */
async function until (cond) {
  const end = Date.now() + 3000
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for the scheduler')
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** @param {number} status @param {unknown} body */
function reply (status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return /** @type {Response} */ (/** @type {unknown} */ ({ ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) }))
}

/** A fake Strava + Garmin: records who asked with what. The Strava token endpoint hands out `acc-<client_id>`; the activity list needs it. */
function fakeProviders () {
  /** @type {{ clientId: string, clientSecret: string, refreshToken: string | undefined }[]} */
  const stravaTokenCalls = []
  /** @type {string[]} */
  const stravaListAuth = []
  /** @type {string[]} */
  const garminTokenKeys = []
  /** @type {string[]} */
  const garminListAuth = []
  const fetchImpl = /** @type {typeof fetch} */ (/** @type {unknown} */ (async (/** @type {string | URL} */ url, /** @type {RequestInit} */ init = {}) => {
    const u = new URL(String(url))
    const headers = /** @type {Record<string, string>} */ (init.headers ?? {})
    if (u.hostname === 'www.strava.com' && u.pathname === '/oauth/token') {
      const b = JSON.parse(String(init.body))
      stravaTokenCalls.push({ clientId: b.client_id, clientSecret: b.client_secret, refreshToken: b.refresh_token })
      return reply(200, { access_token: `acc-${b.client_id}`, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: `rotated-${b.client_id}` })
    }
    if (u.hostname === 'www.strava.com' && u.pathname === '/api/v3/athlete/activities') {
      stravaListAuth.push(headers.authorization)
      return reply(200, [])
    }
    if (u.hostname === 'www.strava.com') return reply(404, {})
    if (u.pathname === TOKEN_PATH) {
      const key = headers.authorization.replace(/^ApiKey /, '')
      garminTokenKeys.push(key)
      return reply(200, `token-of-${key}`)
    }
    if (u.pathname === ACTIVITIES_PATH) {
      garminListAuth.push(headers.authorization)
      return reply(200, [])
    }
    return reply(404, '')
  }))
  return { fetchImpl, stravaTokenCalls, stravaListAuth, garminTokenKeys, garminListAuth }
}

/** @param {{ env?: Record<string, string>, store?: ReturnType<typeof memoryStore>, pool?: ReturnType<typeof recordingPool>, providers?: ReturnType<typeof fakeProviders> }} [o] */
function compose ({ env = {}, store = memoryStore(), pool = recordingPool(), providers = fakeProviders() } = {}) {
  /** @type {string[]} */
  const lines = []
  const syncs = createProviderSyncs({ pool: /** @type {any} */ (pool), store: /** @type {any} */ (store), env, ownerId: 1, statusFor: () => null, fetchImpl: providers.fetchImpl, log: (l) => lines.push(l) })
  return { syncs, store, pool, providers, lines }
}

test('single-user install (env only): the owner syncs Strava with the env credentials and refresh token, exactly as before', async () => {
  const c = compose({ env: OWNER_ENV })
  const sync = await c.syncs.strava.get(1)
  assert.ok(sync)
  assert.deepEqual(await sync.runOnce(), { count: 0, since: 0 })
  assert.deepEqual(c.providers.stravaTokenCalls, [{ clientId: 'env-id', clientSecret: 'env-secret', refreshToken: 'env-refresh' }])
  assert.deepEqual(c.providers.stravaListAuth, ['Bearer acc-env-id'])
  assert.deepEqual(await c.syncs.providersOf(1), { strava: true, garmin: true, garminKeyExpires: '2031-06-30' })
  assert.equal(c.syncs.strava.known(1), true)
})

test('single-user install (env only): the owner syncs Garmin with the env key and its expiry', async () => {
  const c = compose({ env: ENV_GARMIN_ONLY })
  const sync = await c.syncs.garmin.get(1)
  assert.ok(sync)
  await sync.runOnce()
  assert.deepEqual(c.providers.garminTokenKeys, ['env-garmin-key'])
  assert.equal(await c.syncs.strava.get(1), null, 'no Strava env: no Strava')
  assert.deepEqual(await c.syncs.providersOf(1), { strava: false, garmin: true, garminKeyExpires: null })
})

test('a non-owner never falls back to the env: without a row they have no provider and nothing is sent anywhere', async () => {
  const c = compose({ env: OWNER_ENV })
  assert.equal(await c.syncs.strava.get(2), null)
  assert.equal(await c.syncs.garmin.get(2), null)
  assert.deepEqual(await c.syncs.providersOf(2), { strava: false, garmin: false, garminKeyExpires: null })
  assert.equal(c.syncs.strava.known(2), false)
  assert.deepEqual(c.providers.stravaTokenCalls, [])
  assert.deepEqual(c.providers.garminTokenKeys, [])
  assert.equal(await c.syncs.strava.get(1) !== null, true, 'the owner is untouched')
})

test('two users with different credentials each hit Strava with their OWN client and their OWN refresh token', async () => {
  const pool = recordingPool({ 2: 'stored-refresh-2', 3: 'stored-refresh-3' })
  const c = compose({ env: OWNER_ENV, pool })
  c.store.setStrava(2, { clientId: 'id-2', clientSecret: 'secret-2' })
  c.store.setStrava(3, { clientId: 'id-3', clientSecret: 'secret-3' })
  for (const user of [2, 3, 1]) await (await c.syncs.strava.get(user))?.runOnce()
  assert.deepEqual(c.providers.stravaTokenCalls, [
    { clientId: 'id-2', clientSecret: 'secret-2', refreshToken: 'stored-refresh-2' },
    { clientId: 'id-3', clientSecret: 'secret-3', refreshToken: 'stored-refresh-3' },
    { clientId: 'env-id', clientSecret: 'env-secret', refreshToken: 'env-refresh' }
  ])
  assert.deepEqual(c.providers.stravaListAuth, ['Bearer acc-id-2', 'Bearer acc-id-3', 'Bearer acc-env-id'])
  // and every statement that wrote or read a user's rows carried that user's id, never another's
  const rotated = pool.queries.filter((q) => /INSERT INTO strava_token/.test(q.sql)).map((q) => [q.values[0], q.values[1]])
  assert.deepEqual(rotated, [[2, 'rotated-id-2'], [3, 'rotated-id-3'], [1, 'rotated-env-id']])
})

test('two users with different Garmin keys each hit Garmin with their OWN key; a user without one has none', async () => {
  const c = compose({ env: ENV_GARMIN_ONLY })
  c.store.setGarmin(2, { apiKey: 'key-2', expires: '2032-01-02' })
  c.store.setGarmin(3, { apiKey: 'key-3' })
  for (const user of [2, 3, 1]) await (await c.syncs.garmin.get(user))?.runOnce()
  assert.deepEqual(c.providers.garminTokenKeys, ['key-2', 'key-3', 'env-garmin-key'])
  assert.deepEqual(c.providers.garminListAuth, ['Bearer token-of-key-2', 'Bearer token-of-key-3', 'Bearer token-of-env-garmin-key'])
  assert.equal(await c.syncs.garmin.get(4), null)
  assert.deepEqual(await c.syncs.providersOf(2), { strava: false, garmin: true, garminKeyExpires: '2032-01-02' })
  assert.deepEqual(await c.syncs.providersOf(3), { strava: false, garmin: true, garminKeyExpires: null })
  assert.deepEqual(await c.syncs.providersOf(4), { strava: false, garmin: false, garminKeyExpires: null })
})

test('a user without credentials gets "none" while another is configured; and with no stored token a non-owner never sends an empty refresh', async () => {
  const c = compose({ env: OWNER_ENV })
  c.store.setStrava(2, { clientId: 'id-2', clientSecret: 'secret-2' })
  assert.ok(await c.syncs.strava.get(2))
  assert.equal(await c.syncs.strava.get(3), null)
  // user 2 is connected but has not authorised yet (no refresh token stored): the pull fails as an auth error, with no request
  const sync = /** @type {NonNullable<Awaited<ReturnType<typeof c.syncs.strava.get>>>} */ (await c.syncs.strava.get(2))
  await assert.rejects(() => sync.runOnce(), (err) => {
    assert.match(/** @type {Error} */ (err).message, /no refresh token/)
    assert.equal(classifyStravaError(/** @type {any} */ (err)), 'strava_auth')
    return true
  })
  assert.deepEqual(c.providers.stravaTokenCalls, [])
})

test('when a row wins for the owner the env refresh token is not used (it belongs to the env app); the stored one is', async () => {
  const pool = recordingPool({ 1: 'stored-refresh-1' })
  const c = compose({ env: OWNER_ENV, pool })
  c.store.setStrava(1, { clientId: 'own-app', clientSecret: 'own-secret' })
  await (await c.syncs.strava.get(1))?.runOnce()
  assert.deepEqual(c.providers.stravaTokenCalls, [{ clientId: 'own-app', clientSecret: 'own-secret', refreshToken: 'stored-refresh-1' }])
  // the row goes: the owner is back on the env
  c.store.drop(1, 'strava')
  await (await c.syncs.strava.get(1))?.runOnce()
  assert.equal(c.providers.stravaTokenCalls.at(-1)?.clientId, 'env-id')
})

test('one sync object per user, rebuilt only when that user\'s credential row changes; concurrent callers share one', async () => {
  const c = compose({ pool: recordingPool({ 2: 'stored-refresh-2' }) })
  c.store.setStrava(2, { clientId: 'id-2', clientSecret: 'secret-2' })
  const [a, b] = await Promise.all([c.syncs.strava.get(2), c.syncs.strava.get(2)])
  assert.ok(a && a === b, 'two concurrent first calls build ONE object (one guard)')
  assert.equal(await c.syncs.strava.get(2), a, 'unchanged row: the same object')
  c.store.setStrava(2, { clientId: 'id-2b', clientSecret: 'secret-2b' })
  const rebuilt = await c.syncs.strava.get(2)
  assert.notEqual(rebuilt, a, 'a changed row: a new object with the new credentials')
  await rebuilt?.runOnce()
  assert.equal(c.providers.stravaTokenCalls.at(-1)?.clientId, 'id-2b')
  c.store.drop(2, 'strava')
  assert.equal(await c.syncs.strava.get(2), null, 'a removed row: no provider any more')
  assert.equal(c.syncs.strava.known(2), false)
})

test('users(): the users with credentials, ascending; the owner only with env values or a row of their own', async () => {
  const withEnv = compose({ env: OWNER_ENV })
  withEnv.store.setStrava(3, { clientId: 'i', clientSecret: 's' })
  withEnv.store.setStrava(2, { clientId: 'i', clientSecret: 's' })
  assert.deepEqual(await withEnv.syncs.strava.users(), [1, 2, 3])
  const noEnv = compose()
  noEnv.store.setStrava(3, { clientId: 'i', clientSecret: 's' })
  assert.deepEqual(await noEnv.syncs.strava.users(), [3])
  assert.deepEqual(await noEnv.syncs.garmin.users(), [])
})

test('a credential read that fails rejects get (a route answers 500) and refresh never rejects; no secret reaches the log', async () => {
  const c = compose({ env: OWNER_ENV })
  c.store.setStrava(2, { clientId: 'id-2', clientSecret: 'SECRET-VALUE-2' })
  c.store.get = async () => { throw new Error('db down') }
  await assert.rejects(() => c.syncs.strava.get(2), /db down/)
  assert.equal(await c.syncs.strava.refresh(2), false)
  await c.syncs.refresh(2)
  assert.ok(!c.lines.join('\n').includes('SECRET-VALUE-2'))
  assert.match(c.lines[0], /provider_credentials_read_failed/)
})

test('the scheduler walks the users one after the other: never two pulls at once, one failure never stops the next, the owner included', async () => {
  let live = 0
  let peak = 0
  /** @type {number[]} */
  const order = []
  /** @type {string[]} */
  const lines = []
  /** @param {number} user */
  const syncFor = async (user) => (user === 4 ? null : {
    async runOnce () {
      live++; peak = Math.max(peak, live); order.push(user)
      await new Promise((r) => setTimeout(r, 5))
      live--
      if (user === 2) throw Object.assign(new Error('boom detail'), { rateLimited: true })
      return { count: user * 10 }
    }
  })
  const loop = startProviderLoop({ name: 'strava', users: async () => [1, 2, 3, 4], syncFor, intervalMinutes: 30, log: (l) => lines.push(l) })
  await loop.tick() // returns at once while the first walk (started by the constructor) is running: no second walk
  await until(() => lines.length >= 3)
  loop.stop()
  assert.deepEqual(order, [1, 2, 3], 'sequential, in order, the user without a sync skipped')
  assert.equal(peak, 1)
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [
    { event: 'strava_sync', user: 1, activities: 10 },
    { event: 'strava_sync_failed', user: 2, message: 'boom detail' },
    { event: 'strava_sync', user: 3, activities: 30 }
  ])
})

test('the scheduler: a failing user list or a throwing log never rejects; stop() ends a walk before its next user', async () => {
  /** @type {string[]} */
  const lines = []
  const failing = startProviderLoop({ name: 'garmin', users: async () => { throw new Error('db down') }, syncFor: async () => null, intervalMinutes: 60, log: (l) => lines.push(l) })
  await until(() => lines.length >= 1) // the first walk (started by the constructor) ends
  await failing.tick()
  failing.stop()
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ event: 'garmin_sync_users_failed', message: 'db down' }, { event: 'garmin_sync_users_failed', message: 'db down' }])

  /** @type {number[]} */
  const ran = []
  /** @type {{ stop: () => void }} */
  let loop
  loop = startProviderLoop({
    name: 'strava',
    users: async () => [1, 2, 3],
    syncFor: async (user) => ({ async runOnce () { ran.push(user); if (user === 1) loop.stop(); return { count: 0 } } }),
    intervalMinutes: 30,
    log: () => { throw new Error('the log is broken') }
  })
  await until(() => ran.length >= 1)
  await new Promise((r) => setTimeout(r, 30)) // a walk that ignored stop() would have reached user 2 by now
  assert.deepEqual(ran, [1], 'stopped after the first user')
})

test('the Strava and Garmin schedulers use the registry: only users with credentials, Garmin off while its tables are missing, a coarse Garmin code', async () => {
  const c = compose({ env: OWNER_ENV, pool: recordingPool({ 2: 'stored-refresh-2' }) })
  c.store.setStrava(2, { clientId: 'id-2', clientSecret: 'secret-2' })
  c.store.setGarmin(3, { apiKey: 'key-3' })
  const s = startStravaLoop(c.syncs, { intervalMinutes: 30, log: quiet })
  await until(() => c.providers.stravaTokenCalls.length >= 2)
  s.stop()
  assert.deepEqual(c.providers.stravaTokenCalls.map((t) => t.clientId), ['env-id', 'id-2'], 'the owner (env) then user 2; user 3 has no Strava')

  const off = createProviderSyncs({ pool: /** @type {any} */ (recordingPool()), store: /** @type {any} */ (c.store), env: OWNER_ENV, ownerId: 1, statusFor: () => null, fetchImpl: c.providers.fetchImpl, garminAvailable: () => false, log: quiet })
  const g = startGarminLoop(off, { intervalMinutes: 60, log: quiet })
  await new Promise((r) => setTimeout(r, 20))
  g.stop()
  assert.deepEqual(c.providers.garminTokenKeys, [], 'the optional garmin tables are missing: no pull')

  /** @type {string[]} */
  const lines = []
  const refused = /** @type {typeof fetch} */ (/** @type {unknown} */ (async () => reply(401, '')))
  const bad = createProviderSyncs({ pool: /** @type {any} */ (recordingPool()), store: /** @type {any} */ (c.store), env: {}, ownerId: 1, statusFor: () => null, fetchImpl: refused, log: quiet })
  const g2 = startGarminLoop(bad, { intervalMinutes: 60, log: (l) => lines.push(l) })
  await until(() => lines.length >= 1)
  g2.stop()
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ event: 'garmin_sync_failed', user: 3, code: 'garmin_auth' }])
  assert.ok(!lines.join('').includes('key-3'))
})

test('trigger options follow what the last look said; a run does nothing for a user without credentials', async () => {
  const c = compose({ env: OWNER_ENV, pool: recordingPool({ 2: 'stored-refresh-2' }) })
  const t2 = c.syncs.triggerOptions(2)
  assert.deepEqual([t2.hasStrava(), t2.hasGarmin()], [false, false])
  assert.equal(await t2.runStrava(), undefined)
  assert.equal(await t2.runGarmin(), undefined)
  assert.equal(c.providers.stravaTokenCalls.length, 0)
  c.store.setStrava(2, { clientId: 'id-2', clientSecret: 'secret-2' })
  await c.syncs.refresh(2)
  assert.equal(t2.hasStrava(), true)
  assert.deepEqual(await t2.runStrava(), { count: 0, since: 0 }, 'now it pulls, with user 2\'s own app')
  assert.equal(c.providers.stravaTokenCalls.at(-1)?.clientId, 'id-2')
  assert.equal(c.syncs.triggerOptions(1).hasStrava(), true, 'the owner is known from the env at once')
  assert.throws(() => c.syncs.triggerOptions(0), TypeError)
})

test('nothing secret is logged: failing pulls of both providers log ids, counts and coarse codes only (no client secret, refresh token, key or authorization header)', async () => {
  /** @type {string[]} */
  const lines = []
  const refused = /** @type {typeof fetch} */ (/** @type {unknown} */ (async () => reply(401, 'the key gk-LEAK and secret SECRET-LEAK were refused')))
  const pool = recordingPool({ 2: 'REFRESH-LEAK' })
  const store = memoryStore()
  store.setStrava(2, { clientId: 'id-2', clientSecret: 'SECRET-LEAK' })
  store.setGarmin(2, { apiKey: 'gk-LEAK' })
  const syncs = createProviderSyncs({ pool: /** @type {any} */ (pool), store: /** @type {any} */ (store), env: {}, ownerId: 1, statusFor: () => null, fetchImpl: refused, log: (l) => lines.push(l) })
  const s = startStravaLoop(syncs, { intervalMinutes: 30, log: (l) => lines.push(l) })
  const g = startGarminLoop(syncs, { intervalMinutes: 60, log: (l) => lines.push(l) })
  await until(() => lines.length >= 2)
  s.stop(); g.stop()
  assert.ok(lines.length >= 2, 'both failures were logged')
  for (const secret of ['SECRET-LEAK', 'REFRESH-LEAK', 'gk-LEAK', 'Bearer', 'ApiKey']) assert.ok(!lines.join('\n').includes(secret), secret)
  assert.deepEqual(lines.map((l) => JSON.parse(l).event).sort(), ['garmin_sync_failed', 'strava_sync_failed'])
})

test('a slow credential read that started before a change never replaces the newer sync object: the late caller gets the current one', async () => {
  const c = compose({ pool: recordingPool({ 2: 'stored-refresh-2' }) })
  c.store.setStrava(2, { clientId: 'id-2', clientSecret: 'secret-2' })
  const read = c.store.get.bind(c.store)
  const gate = { waiting: false, release: () => {} }
  let slow = true
  c.store.get = /** @type {any} */ ((/** @type {number} */ u, /** @type {'strava' | 'garmin'} */ p) => {
    const answer = Promise.resolve(read(u, p))
    if (!slow) return answer
    slow = false
    return answer.then((row) => new Promise((resolve) => { gate.waiting = true; gate.release = () => resolve(row) }))
  })
  const late = c.syncs.strava.get(2) // reads the OLD row, answers last
  await new Promise((resolve) => setImmediate(resolve))
  c.store.setStrava(2, { clientId: 'id-2b', clientSecret: 'secret-2b' })
  const current = await c.syncs.strava.get(2)
  assert.ok(current)
  assert.equal(gate.waiting, true, 'the slow read is waiting')
  gate.release()
  assert.equal(await late, current, 'the late caller is handed the current object, not one built from the old row')
  assert.equal(await c.syncs.strava.get(2), current, 'and nothing was rebuilt')
  await current.runOnce()
  assert.equal(c.providers.stravaTokenCalls.at(-1)?.clientId, 'id-2b')
})

test('a users list that cannot be read still walks the owner on env credentials (logged once); other users are skipped for that tick; without env values it rejects as before', async () => {
  const c = compose({ env: OWNER_ENV })
  c.store.setStrava(2, { clientId: 'id-2', clientSecret: 'SECRET-VALUE-2' })
  c.store.listUsers = async () => { throw new Error('db down') }
  assert.deepEqual(await c.syncs.strava.users(), [1], 'the env-only owner does not depend on the credentials table')
  assert.deepEqual(await c.syncs.garmin.users(), [1])
  const failed = c.lines.filter((l) => l.includes('provider_credentials_list_failed'))
  assert.equal(failed.length, 2, 'one line per provider and tick')
  assert.ok(!c.lines.join('\n').includes('SECRET-VALUE-2'))

  /** @type {string[]} */
  const walk = []
  const loop = startStravaLoop(c.syncs, { intervalMinutes: 30, log: (l) => walk.push(l) })
  await until(() => walk.length >= 1)
  loop.stop()
  assert.deepEqual(walk.map((l) => JSON.parse(l)), [{ event: 'strava_sync', user: 1, activities: 0 }])
  assert.deepEqual(c.providers.stravaTokenCalls.map((q) => q.clientId), ['env-id'], 'user 2 was not pulled')

  const noEnv = compose()
  noEnv.store.listUsers = async () => { throw new Error('db down') }
  await assert.rejects(() => noEnv.syncs.strava.users(), /db down/)
})

/** A fake provider whose FIRST Strava token request (the old object's pull) waits for `release()`; records the client id of every request. */
function gatedStrava ({ failFirst = false } = {}) {
  const providers = fakeProviders()
  /** @type {string[]} */
  const sent = []
  /** @type {(() => void)[]} */
  const gates = []
  let first = true
  const fetchImpl = /** @type {typeof fetch} */ (/** @type {unknown} */ (async (/** @type {string | URL} */ url, /** @type {RequestInit} */ init = {}) => {
    if (new URL(String(url)).pathname === '/oauth/token') {
      sent.push(JSON.parse(String(init.body)).client_id)
      if (first) {
        first = false
        await new Promise((resolve) => gates.push(() => resolve(undefined)))
        if (failFirst) throw new Error('network down')
      }
    }
    return providers.fetchImpl(url, init)
  }))
  return { providers: { ...providers, fetchImpl }, sent, release: () => gates.forEach((g) => g()) }
}
const idle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }

test('one pull in flight per USER across rebuilds: after a credential change the new object waits for the old one\'s pull to settle, and the stored refresh token ends as the NEW object\'s', async () => {
  const gate = gatedStrava()
  const pool = recordingPool({ 2: 'stored-refresh-2' })
  const c = compose({ pool, providers: /** @type {any} */ (gate.providers) })
  c.store.setStrava(2, { clientId: 'id-2', clientSecret: 'secret-2' })
  const old = await c.syncs.strava.get(2)
  const oldRun = old?.runOnce()
  await idle()
  assert.deepEqual(gate.sent, ['id-2'], 'the old pull is blocked at its token request')
  c.store.setStrava(2, { clientId: 'id-2b', clientSecret: 'secret-2b' })
  const neu = await c.syncs.strava.get(2)
  assert.notEqual(neu, old)
  const newRun = neu?.runOnce()
  assert.equal(neu?.runOnce(), newRun, 'concurrent callers of one object still share one run')
  await idle()
  assert.deepEqual(gate.sent, ['id-2'], 'the new object sent nothing while the old pull is in flight')
  gate.release()
  await Promise.all([oldRun, newRun])
  assert.deepEqual(gate.sent, ['id-2', 'id-2b'])
  const saves = pool.queries.filter((q) => /INSERT INTO strava_token/.test(q.sql)).map((q) => q.values[1])
  assert.deepEqual(saves, ['rotated-id-2', 'rotated-id-2b'], 'the new object\'s token is the last write')
})

test('a run on the new object starts after the old one settles whatever its outcome (a failed old pull included), and nothing is an unhandled rejection', async () => {
  const gate = gatedStrava({ failFirst: true })
  /** @type {unknown[]} */
  const unhandled = []
  const onUnhandled = (/** @type {unknown} */ e) => { unhandled.push(e) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const c = compose({ pool: recordingPool({ 2: 'stored-refresh-2', 3: 'stored-refresh-3' }), providers: /** @type {any} */ (gate.providers) })
    c.store.setStrava(2, { clientId: 'id-2', clientSecret: 'secret-2' })
    const old = await c.syncs.strava.get(2)
    const oldRun = old?.runOnce()
    const oldOutcome = oldRun?.then(() => 'ok', (e) => e.message)
    await idle()
    c.store.setStrava(2, { clientId: 'id-2b', clientSecret: 'secret-2b' })
    const neu = await c.syncs.strava.get(2)
    const newRun = neu?.runOnce()
    await idle()
    assert.deepEqual(gate.sent, ['id-2'])
    gate.release()
    assert.deepEqual(await newRun, { count: 0, since: 0 })
    assert.equal(await oldOutcome, 'network down', 'the old caller still sees its own failure')
    assert.deepEqual(gate.sent, ['id-2', 'id-2b'])
    await idle()
    assert.deepEqual(unhandled, [])
    // another user is never held back by this one
    c.store.setStrava(3, { clientId: 'id-3', clientSecret: 'secret-3' })
    assert.deepEqual(await (await c.syncs.strava.get(3))?.runOnce(), { count: 0, since: 0 })
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

/** A registry over a fake `build`: user 2 has a credential row whose version the test bumps to force a rebuild. */
function fakeRegistry (/** @type {(n: number) => any} */ build, /** @type {Record<string, unknown>} */ extra = {}) {
  let version = 1
  let built = 0
  /** @type {string[]} */
  const lines = []
  const registry = createRegistry({
    provider: 'strava',
    ownerId: 1,
    store: /** @type {any} */ ({ get: async () => ({ version: `v${version}` }), listUsers: async () => [2] }),
    fromRow: () => ({ creds: {}, keyExpires: null }),
    fromEnv: () => null,
    build: () => build(++built),
    log: (l) => lines.push(l),
    ...extra
  })
  return { registry, lines, rebuild: () => { version++ } }
}

test('a run behind a previous object\'s run that never settles waits only up to the bound, logs one line without a secret, and proceeds', async () => {
  const f = fakeRegistry((n) => ({ runOnce: () => (n === 1 ? new Promise(() => {}) : Promise.resolve({ count: n })) }), { previousRunWaitMs: 25 })
  // the bound's timer is unref'd (it must never keep the server alive), so the test holds the event loop open itself
  const keepAlive = setInterval(() => {}, 1000)
  try {
    const old = await f.registry.get(2)
    old?.runOnce()
    f.rebuild()
    const neu = await f.registry.get(2)
    assert.notEqual(neu, old)
    assert.deepEqual(await neu?.runOnce(), { count: 2 })
    const lines = f.lines.map((l) => JSON.parse(l))
    assert.deepEqual(lines, [{ event: 'provider_previous_run_timeout', provider: 'strava', user: 2 }])
  } finally {
    clearInterval(keepAlive)
  }
})

test('the bound timer is unref\'d and cleared when the previous run settles in time (and nothing rejects unhandled)', async () => {
  /** @type {{ cleared: number, unref: number, set: number }} */
  const seen = { cleared: 0, unref: 0, set: 0 }
  /** @type {{ go: (() => void) | null }} */
  const release = { go: null }
  const f = fakeRegistry((n) => ({ runOnce: () => (n === 1 ? new Promise((r) => { release.go = () => r({ count: 0 }) }) : Promise.resolve({ count: n })) }), {
    previousRunWaitMs: 60_000,
    setTimer: () => { seen.set++; return { unref: () => { seen.unref++ } } },
    clearTimer: () => { seen.cleared++ }
  })
  const old = await f.registry.get(2)
  const oldRun = old?.runOnce()
  f.rebuild()
  const neu = await f.registry.get(2)
  const newRun = neu?.runOnce()
  assert.equal(seen.set, 1)
  assert.equal(seen.unref, 1)
  assert.equal(seen.cleared, 0, 'still waiting')
  release.go?.()
  await Promise.all([oldRun, newRun])
  assert.equal(seen.cleared, 1)
  assert.deepEqual(f.lines, [])
})

test('the object handed out is the built sync object itself: prototype members and live getters stay, only runOnce is wrapped', async () => {
  class Built {
    n = 1
    get live () { return this.n }
    hello () { return `hello ${this.n}` }
    runOnce () { return Promise.resolve({ count: this.n }) }
  }
  const built = new Built()
  const f = fakeRegistry(() => built)
  const got = /** @type {any} */ (await f.registry.get(2))
  assert.ok(got instanceof Built)
  assert.equal(got.hello(), 'hello 1')
  built.n = 5
  assert.equal(got.live, 5, 'a getter is read live, never frozen at wrap time')
  assert.equal(got.hello(), 'hello 5')
  assert.deepEqual(await got.runOnce(), { count: 5 })
})
