import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAuthService } from '../src/sessions.js'
import { createAuthRoutes } from '../src/auth-routes.js'
import { hashPassword } from '../src/password.js'
import { createPasswordLinks } from '../src/password-links.js'
import { memoryLinkStore, memoryAuthStore, hashOfToken, FAST_SCRYPT } from './auth-helper.js'

const PW = 'correct horse battery'
const DAY = 86_400_000

/** A running /auth server over the in-memory store, with a movable clock.
 * @param {{ passwords?: Record<string, string>, addressLimit?: number, usernameLimit?: number, verify?: (p: string, s: string) => Promise<boolean>,
 *   openCacheMs?: number, touchIntervalMs?: number, allowedHosts?: string[], log?: (l: string) => void }} [o] */
async function setup ({ passwords = { owner: PW, andrea: 'andrea has a long password' }, addressLimit = 1000, usernameLimit = 1000, verify, openCacheMs, touchIntervalMs, allowedHosts, log = () => {} } = {}) {
  const store = memoryAuthStore()
  const clock = { t: Date.parse('2030-01-10T12:00:00Z') }
  const now = () => clock.t
  const auth = createAuthService({ store, now, log, params: FAST_SCRYPT, ...(verify ? { verify } : {}), ...(openCacheMs != null ? { openCacheMs } : {}), ...(touchIntervalMs != null ? { touchIntervalMs } : {}) })
  for (const [name, pw] of Object.entries(passwords)) {
    if (name !== 'owner') await store.addUser(name)
    assert.equal(await auth.setPassword(name, pw), true)
  }
  const linkStore = memoryLinkStore(store)
  const links = createPasswordLinks({ store: linkStore, now, params: FAST_SCRYPT, onPasswordSet: () => auth.passwordChanged() })
  const routes = createAuthRoutes({ auth, links, now, log, addressLimit, usernameLimit, allowedHosts })
  const server = http.createServer(async (req, res) => {
    const url = new URL(/** @type {string} */ (req.url), 'http://localhost')
    if (!(await routes.handle(req, res, url))) { res.writeHead(404); res.end('{"error":"outer"}') }
  })
  await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  /** @param {string} method @param {string} path @param {{ body?: unknown, raw?: string, headers?: Record<string, string | undefined>, host?: string }} [opts]
   * @returns {Promise<{ status: number | undefined, headers: http.IncomingHttpHeaders, body: any, text: string }>} */
  function call (method, path, { body, raw, headers = {}, host } = {}) {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body))
    /** @type {Record<string, string | number>} */
    const h = { host: host ?? `127.0.0.1:${port}`, 'x-hc-auth': '1' }
    if (payload !== undefined) { h['content-type'] = 'application/json'; h['content-length'] = Buffer.byteLength(payload) }
    for (const [k, v] of Object.entries(headers)) { if (v === undefined) delete h[k]; else h[k] = v }
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
        let text = ''
        res.on('data', (c) => { text += c })
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, body: text ? JSON.parse(text) : null }))
      })
      req.on('error', reject)
      req.end(payload)
    })
  }
  /** @param {string} username @param {string} password @param {Record<string, string | undefined>} [headers] */
  const login = (username, password, headers) => call('POST', '/auth/login', { body: { username, password }, headers })
  /** The token out of a Set-Cookie. @param {{ headers: http.IncomingHttpHeaders }} r */
  const tokenOf = (r) => /** @type {RegExpExecArray} */ (/^hc_session=([A-Za-z0-9_-]+);/.exec(String(r.headers['set-cookie']?.[0])))[1]
  return { store, clock, auth, links, linkStore, call, login, tokenOf, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('POST /auth/login: 200 {username} and a session cookie (HttpOnly, SameSite=Lax, Path=/, 30 days), no Secure over plain HTTP', async () => {
  const t = await setup()
  try {
    const r = await t.login('andrea', 'andrea has a long password')
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { username: 'andrea' })
    assert.equal(r.headers['cache-control'], 'no-store')
    const cookie = String(r.headers['set-cookie']?.[0])
    assert.match(cookie, /^hc_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/)
    assert.equal(r.headers['set-cookie']?.length, 1)
  } finally { await t.close() }
})

test('login cookie: Secure when nginx says the request arrived over HTTPS (X-Forwarded-Proto), not for http or other values', async () => {
  const t = await setup()
  try {
    const https = await t.login('andrea', 'andrea has a long password', { 'x-forwarded-proto': 'https' })
    assert.match(String(https.headers['set-cookie']?.[0]), /; Secure$/)
    for (const v of ['http', 'HTTPS ', 'https, http', 'yes', '']) {
      const r = await t.login('andrea', 'andrea has a long password', { 'x-forwarded-proto': v })
      assert.doesNotMatch(String(r.headers['set-cookie']?.[0]), /Secure/, JSON.stringify(v))
    }
  } finally { await t.close() }
})

test('the database holds only the SHA-256 of the token, with created / last-seen / a 30-day expiry', async () => {
  const t = await setup()
  try {
    const token = t.tokenOf(await t.login('andrea', 'andrea has a long password'))
    assert.equal(Buffer.from(token, 'base64url').length, 32, '32 random bytes')
    assert.equal(t.store.sessions.size, 1)
    const [[key, s]] = [...t.store.sessions]
    assert.equal(key, hashOfToken(token).toString('hex'))
    assert.notEqual(key, Buffer.from(token, 'base64url').toString('hex'), 'not the token itself')
    assert.equal(s.userId, 2)
    assert.equal(s.expiresAt.getTime() - s.createdAt.getTime(), 30 * DAY)
    assert.equal(s.lastSeenAt.getTime(), s.createdAt.getTime())
    const other = t.tokenOf(await t.login('andrea', 'andrea has a long password'))
    assert.notEqual(other, token, 'a new random token per login')
  } finally { await t.close() }
})

test('usernames are compared case-insensitively', async () => {
  const t = await setup()
  try {
    const r = await t.login('AnDrEa', 'andrea has a long password')
    assert.deepEqual([r.status, r.body], [200, { username: 'andrea' }])
  } finally { await t.close() }
})

test('wrong password, unknown user and a user without a password: the same 401, the same body, the same single password check', async () => {
  /** @type {string[]} */
  const verified = []
  const t = await setup({ verify: async (p, stored) => { verified.push(stored.startsWith('scrypt$') ? 'hash' : 'other'); return false } })
  try {
    await t.store.addUser('nopass')
    const answers = [
      await t.login('andrea', 'wrong password here!'),
      await t.login('ghost', 'wrong password here!'),
      await t.login('nopass', 'wrong password here!'),
      await t.login('andrea', 'x'.repeat(12)), // a password of a valid shape
      await t.login('ghost', 'x'.repeat(12))
    ]
    for (const r of answers) {
      assert.equal(r.status, 401)
      assert.deepEqual(r.body, { error: 'invalid_credentials' })
      assert.equal(r.headers['set-cookie'], undefined)
    }
    assert.equal(new Set(answers.map((r) => r.text)).size, 1, 'byte-identical bodies')
    assert.deepEqual(verified, ['hash', 'hash', 'hash', 'hash', 'hash'], 'one password verification for every well-formed attempt, user or not')
    assert.equal(t.store.sessions.size, 0)
  } finally { await t.close() }
})

test('a user with no password cannot sign in even with the empty or a guessed one', async () => {
  const t = await setup({ passwords: {} })
  try {
    await t.store.addUser('nopass')
    for (const pw of ['', 'a'.repeat(12), PW]) assert.equal((await t.login('nopass', pw)).status, 401)
  } finally { await t.close() }
})

test('malformed login bodies: 400 bad_json / bad_request, 415 without JSON, 413 over 16 KB; a badly shaped credential is the generic 401', async () => {
  const t = await setup()
  try {
    assert.deepEqual((await t.call('POST', '/auth/login', { raw: '{nope' })).body, { error: 'bad_json' })
    for (const body of [[], 'x', null, 5, {}, { username: 'a' }, { password: PW }, { username: 5, password: PW }, { username: 'andrea', password: 5 },
      { username: 'andrea', password: PW, extra: 1 }, { username: ['andrea'], password: PW }]) {
      const r = await t.call('POST', '/auth/login', { body })
      assert.deepEqual([r.status, r.body], [400, { error: 'bad_request' }], JSON.stringify(body))
    }
    const plain = await t.call('POST', '/auth/login', { raw: JSON.stringify({ username: 'andrea', password: PW }), headers: { 'content-type': 'text/plain' } })
    assert.deepEqual([plain.status, plain.body], [415, { error: 'unsupported_media_type' }])
    const big = await t.call('POST', '/auth/login', { body: { username: 'andrea', password: 'x'.repeat(20_000) } })
    assert.deepEqual([big.status, big.body], [413, { error: 'payload_too_large' }])
    for (const body of [{ username: 'and rea', password: PW }, { username: 'andrea', password: 'short' }, { username: 'andrea', password: 'x'.repeat(300) }, { username: '', password: PW }]) {
      const r = await t.call('POST', '/auth/login', { body })
      assert.deepEqual([r.status, r.body], [401, { error: 'invalid_credentials' }], JSON.stringify(body).slice(0, 60))
    }
  } finally { await t.close() }
})

test('admission: Host allowlist (421), X-HC-Auth header (403), a cross-origin write (403); no CORS headers anywhere', async () => {
  const t = await setup()
  try {
    const good = { username: 'andrea', password: 'andrea has a long password' }
    assert.deepEqual((await t.call('POST', '/auth/login', { body: good, host: 'evil.example' })).body, { error: 'misdirected' })
    for (const [method, path] of [['POST', '/auth/login'], ['GET', '/auth/session'], ['POST', '/auth/logout']]) {
      const r = await t.call(method, path, { body: method === 'POST' && path === '/auth/login' ? good : undefined, headers: { 'x-hc-auth': undefined } })
      assert.deepEqual([r.status, r.body], [403, { error: 'forbidden' }], path)
    }
    assert.equal((await t.call('GET', '/auth/session', { headers: { 'x-hc-auth': '0' } })).status, 403)
    const cross = await t.call('POST', '/auth/login', { body: good, headers: { origin: 'https://evil.example' } })
    assert.deepEqual([cross.status, cross.body], [403, { error: 'forbidden_origin' }])
    const site = await t.call('POST', '/auth/login', { body: good, headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(site.status, 403)
    const pre = await t.call('OPTIONS', '/auth/login', { headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } })
    assert.equal(pre.status, 405, 'a preflight is not a route here')
    for (const r of [cross, site, pre]) for (const k of Object.keys(r.headers)) assert.doesNotMatch(k, /^access-control-/i)
    assert.equal(t.store.sessions.size, 0)
  } finally { await t.close() }
})

test('routing: unknown /auth path 404, wrong method 405 with Allow, non-/auth paths are not handled', async () => {
  const t = await setup()
  try {
    assert.deepEqual((await t.call('GET', '/auth/nope')).body, { error: 'not_found' })
    const m = await t.call('GET', '/auth/login')
    assert.deepEqual([m.status, m.body, m.headers.allow], [405, { error: 'method_not_allowed' }, 'POST'])
    assert.equal((await t.call('POST', '/auth/session')).status, 405)
    assert.equal((await t.call('GET', '/auth/logout')).status, 405)
    assert.deepEqual((await t.call('GET', '/authx')).body, { error: 'outer' })
    assert.deepEqual((await t.call('GET', '/food/products')).body, { error: 'outer' })
  } finally { await t.close() }
})

test('login is rate limited per client address (429) whatever the usernames, and per username (429) whatever the address; the window resets', async () => {
  const t = await setup({ addressLimit: 3, usernameLimit: 100 })
  try {
    for (let i = 0; i < 3; i++) assert.equal((await t.login(`ghost${i}`, 'wrong password here!')).status, 401)
    const over = await t.login('andrea', 'andrea has a long password')
    assert.deepEqual([over.status, over.body], [429, { error: 'rate_limited' }], 'even the right password is refused once over')
    assert.equal(over.headers['set-cookie'], undefined)
    t.clock.t += 15 * 60_000
    assert.equal((await t.login('andrea', 'andrea has a long password')).status, 200)
  } finally { await t.close() }
  const u = await setup({ addressLimit: 1000, usernameLimit: 2 })
  try {
    assert.equal((await u.login('andrea', 'wrong password here!')).status, 401)
    assert.equal((await u.login('ANDREA', 'wrong password here!')).status, 401, 'the case-folded name is the key')
    assert.equal((await u.login('andrea', 'andrea has a long password')).status, 429)
    assert.equal((await u.login('ghost', 'wrong password here!')).status, 401, 'another username has its own budget')
    assert.equal((await u.login('ghost2', 'wrong password here!')).status, 401)
    u.clock.t += 15 * 60_000
    assert.equal((await u.login('andrea', 'andrea has a long password')).status, 200)
  } finally { await u.close() }
})

test('the address budget is per CLIENT address: the X-HC-Client-Address loop-web sets, so one client cannot lock everybody out; no / junk header falls back to the socket peer', async () => {
  const t = await setup({ addressLimit: 2, usernameLimit: 1000 })
  try {
    const as = (/** @type {string} */ addr) => ({ 'x-hc-client-address': addr })
    for (let i = 0; i < 2; i++) assert.equal((await t.login(`ghost${i}`, 'wrong password here!', as('203.0.113.9'))).status, 401)
    assert.equal((await t.login('andrea', 'andrea has a long password', as('203.0.113.9'))).status, 429, 'that client is over its own budget')
    const other = await t.login('andrea', 'andrea has a long password', as('198.51.100.7'))
    assert.equal(other.status, 200, 'another client address is untouched')
    assert.equal((await t.login('andrea', 'andrea has a long password', as('2001:DB8::1'))).status, 200, 'an IPv6 literal is a key too')
    // without the header (a direct request) and with junk, the socket peer is the key: ONE shared budget
    for (const headers of [{}, as('not an address'), as(''), as('203.0.113.9, 198.51.100.7'), as('1.2.3.4:80')]) {
      t.clock.t += 15 * 60_000
      assert.equal((await t.login('x1', 'wrong password here!', headers)).status, 401)
      assert.equal((await t.login('x2', 'wrong password here!', headers)).status, 401)
      assert.equal((await t.login('x3', 'wrong password here!', headers)).status, 429, JSON.stringify(headers))
    }
    // the case of an IPv6 literal does not make a second budget
    t.clock.t += 15 * 60_000
    assert.equal((await t.login('y1', 'wrong password here!', as('2001:DB8::1'))).status, 401)
    assert.equal((await t.login('y2', 'wrong password here!', as('2001:db8::1'))).status, 401)
    assert.equal((await t.login('y3', 'wrong password here!', as('2001:db8::1'))).status, 429)
  } finally { await t.close() }
})

test('the per-username budget counts FAILED attempts: any number of successful logins never locks a user out, a success gives back only its own attempt (a guesser\'s failures stay counted), and failures are still capped', async () => {
  const t = await setup({ addressLimit: 1000, usernameLimit: 3 })
  try {
    for (let i = 0; i < 10; i++) assert.equal((await t.login('andrea', 'andrea has a long password')).status, 200, `success ${i}`)
    assert.equal((await t.login('andrea', 'wrong password here!')).status, 401)
    assert.equal((await t.login('andrea', 'wrong password here!')).status, 401)
    assert.equal((await t.login('andrea', 'andrea has a long password')).status, 200, 'a success under the cap')
    // the success gave back only its own attempt: the two failures still count, so one more is allowed and the next attempt is refused unseen
    assert.equal((await t.login('ANDREA', 'wrong password here!')).status, 401, 'the third failure')
    const over = await t.login('andrea', 'andrea has a long password')
    assert.deepEqual([over.status, over.body], [429, { error: 'rate_limited' }], 'an anonymous client can lock a named user out for the window')
    assert.equal(over.headers['set-cookie'], undefined)
    t.clock.t += 15 * 60_000
    assert.equal((await t.login('andrea', 'andrea has a long password')).status, 200)
  } finally { await t.close() }
})

test('a login the backend could not check (500) does not use up the username budget: an outage never locks a user out', async () => {
  let down = true
  const t = await setup({ addressLimit: 1000, usernameLimit: 2, verify: async (p, stored) => { if (down) throw new Error('db down'); return (await import('../src/password.js')).verifyPassword(p, stored) } })
  try {
    for (let i = 0; i < 5; i++) assert.equal((await t.login('andrea', 'andrea has a long password')).status, 500, `outage ${i}`)
    down = false
    assert.equal((await t.login('andrea', 'andrea has a long password')).status, 200, 'the budget is intact after the outage')
  } finally { await t.close() }
})

test('parallel guesses cannot beat the per-username cap: the budget is taken before the password is checked', async () => {
  const t = await setup({ addressLimit: 1000, usernameLimit: 3 })
  try {
    const rs = await Promise.all(Array.from({ length: 10 }, () => t.login('andrea', 'wrong password here!')))
    assert.deepEqual(rs.map((r) => r.status).sort(), [401, 401, 401, 429, 429, 429, 429, 429, 429, 429])
  } finally { await t.close() }
})

test('a rate-limited attempt does no password work (nothing to time)', async () => {
  let checks = 0
  const t = await setup({ addressLimit: 1, verify: async () => { checks++; return false } })
  try {
    await t.login('andrea', 'wrong password here!')
    await t.login('andrea', 'wrong password here!')
    assert.equal(checks, 1)
  } finally { await t.close() }
})

test('GET /auth/session: 401 without a session, {open:false, username, admin, sharing, viewing} with one, 401 for junk or expired cookies', async () => {
  const t = await setup()
  try {
    const none = await t.call('GET', '/auth/session')
    assert.deepEqual([none.status, none.body], [401, { error: 'unauthenticated' }])
    const token = t.tokenOf(await t.login('andrea', 'andrea has a long password'))
    const ok = await t.call('GET', '/auth/session', { headers: { cookie: `x=1; hc_session=${token}; y=2` } })
    assert.deepEqual([ok.status, ok.body], [200, { open: false, username: 'andrea', admin: false, sharing: false, viewing: null }])
    const andrea = t.store.users.find((u) => u.username === 'andrea')
    Object.assign(/** @type {object} */ (andrea), { admin: true, sharing: true })
    const now = await t.call('GET', '/auth/session', { headers: { cookie: `hc_session=${token}` } })
    assert.deepEqual(now.body, { open: false, username: 'andrea', admin: true, sharing: true, viewing: null }, 'read with the session on every request: a change holds at once')
    for (const junk of ['hc_session=', 'hc_session=abc', `hc_session=${'A'.repeat(43)}`, `hc_session=${'A'.repeat(100)}`, `hc_session=${token}x`, `other=${token}`, 'hc_session=%00']) {
      assert.equal((await t.call('GET', '/auth/session', { headers: { cookie: junk } })).status, 401, junk)
    }
    t.clock.t += 30 * DAY + 1
    const gone = await t.call('GET', '/auth/session', { headers: { cookie: `hc_session=${token}` } })
    assert.equal(gone.status, 401, 'expired = no session')
    assert.equal(t.store.sessions.size, 0, 'the expired row is deleted when it is met')
  } finally { await t.close() }
})

test('the session keeps its fixed 30-day end while last-seen slides (refreshed at most once per interval)', async () => {
  const t = await setup({ touchIntervalMs: 60_000 })
  try {
    const token = t.tokenOf(await t.login('andrea', 'andrea has a long password'))
    const [[, s]] = [...t.store.sessions]
    const created = s.createdAt.getTime()
    const seen = async () => (await t.call('GET', '/auth/session', { headers: { cookie: `hc_session=${token}` } })).status
    t.clock.t += 30_000
    assert.equal(await seen(), 200)
    assert.equal(s.lastSeenAt.getTime(), created, 'not touched inside the interval')
    t.clock.t += 40_000
    assert.equal(await seen(), 200)
    assert.equal(s.lastSeenAt.getTime(), t.clock.t, 'touched after the interval')
    assert.equal(s.expiresAt.getTime(), created + 30 * DAY, 'the end never moves')
  } finally { await t.close() }
})

test('POST /auth/logout: 204, the session row deleted, the cookie cleared; 204 too without a session; the old token is dead', async () => {
  const t = await setup()
  try {
    const token = t.tokenOf(await t.login('andrea', 'andrea has a long password'))
    const out = await t.call('POST', '/auth/logout', { headers: { cookie: `hc_session=${token}` } })
    assert.equal(out.status, 204)
    assert.equal(out.text, '')
    assert.equal(out.headers['cache-control'], 'no-store')
    assert.equal(out.headers['set-cookie']?.[0], 'hc_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0')
    assert.equal(t.store.sessions.size, 0)
    assert.equal((await t.call('GET', '/auth/session', { headers: { cookie: `hc_session=${token}` } })).status, 401)
    const again = await t.call('POST', '/auth/logout')
    assert.equal(again.status, 204)
    assert.match(String(again.headers['set-cookie']?.[0]), /Max-Age=0/)
    const secure = await t.call('POST', '/auth/logout', { headers: { 'x-forwarded-proto': 'https' } })
    assert.match(String(secure.headers['set-cookie']?.[0]), /Max-Age=0; Secure$/)
    // a cross-origin logout is refused like any write
    assert.equal((await t.call('POST', '/auth/logout', { headers: { origin: 'https://evil.example' } })).status, 403)
  } finally { await t.close() }
})

test('logging in again replaces the presented session (no stale token survives a re-login)', async () => {
  const t = await setup()
  try {
    const first = t.tokenOf(await t.login('andrea', 'andrea has a long password'))
    const second = t.tokenOf(await t.login('andrea', 'andrea has a long password', { cookie: `hc_session=${first}` }))
    assert.equal(t.store.sessions.size, 1)
    assert.equal((await t.call('GET', '/auth/session', { headers: { cookie: `hc_session=${first}` } })).status, 401)
    assert.equal((await t.call('GET', '/auth/session', { headers: { cookie: `hc_session=${second}` } })).status, 200)
  } finally { await t.close() }
})

test('expired sessions are cleaned up when somebody signs in', async () => {
  const t = await setup()
  try {
    await t.login('andrea', 'andrea has a long password')
    await t.login('andrea', 'andrea has a long password')
    assert.equal(t.store.sessions.size, 2)
    t.clock.t += 31 * DAY
    await t.login('andrea', 'andrea has a long password')
    assert.equal(t.store.sessions.size, 1)
  } finally { await t.close() }
})

test('open mode: while no user has a password GET /auth/session says {open:true} and login fails generically', async () => {
  const t = await setup({ passwords: {} })
  try {
    const s = await t.call('GET', '/auth/session')
    assert.deepEqual([s.status, s.body], [200, { open: true }])
    assert.equal((await t.login('owner', PW)).status, 401)
    assert.equal(await t.auth.isOpen(), true)
  } finally { await t.close() }
})

test('open mode ends the moment a password is set in this process (no stale open answer), and never reverts from the cache', async () => {
  const t = await setup({ passwords: {}, openCacheMs: 60_000 })
  try {
    assert.equal(await t.auth.isOpen(), true)
    const before = t.store.calls.anyPassword
    assert.equal(await t.auth.isOpen(), true)
    assert.equal(t.store.calls.anyPassword, before, 'the open answer is cached')
    assert.equal(await t.auth.setPassword('owner', PW), true)
    assert.equal(await t.auth.isOpen(), false, 'invalidated by the change')
    const after = t.store.calls.anyPassword
    assert.equal(await t.auth.isOpen(), false)
    assert.equal(t.store.calls.anyPassword, after, 'a required answer is cached for the process')
  } finally { await t.close() }
})

test('a password set by another process (the user script) is seen within the short cache bound', async () => {
  const t = await setup({ passwords: {}, openCacheMs: 2000 })
  try {
    assert.equal(await t.auth.isOpen(), true)
    await t.store.setPassword(1, await hashPassword(PW, FAST_SCRYPT)) // not through this process's service
    assert.equal(await t.auth.isOpen(), true, 'inside the bound the cached answer may stand')
    t.clock.t += 2001
    assert.equal(await t.auth.isOpen(), false)
  } finally { await t.close() }
})

test('a failing open-mode check fails closed: it throws instead of answering open', async () => {
  const t = await setup({ passwords: {} })
  try {
    t.store.anyPassword = async () => { throw new Error('db down') }
    t.clock.t += 60_000
    await assert.rejects(() => t.auth.isOpen(), /db down/)
    const r = await t.call('GET', '/auth/session')
    assert.equal(r.status, 500)
    assert.deepEqual(r.body, { error: 'internal' })
  } finally { await t.close() }
})

test('nothing secret is logged: no password, token, hash or cookie in any log line', async () => {
  /** @type {string[]} */
  const lines = []
  const t = await setup({ addressLimit: 1000, log: (l) => lines.push(l) })
  try {
    const token = t.tokenOf(await t.login('andrea', 'andrea has a long password'))
    await t.login('andrea', 'wrong password here!')
    await t.login('ghost', 'wrong password here!')
    await t.call('GET', '/auth/session', { headers: { cookie: `hc_session=${token}` } })
    await t.call('POST', '/auth/logout', { headers: { cookie: `hc_session=${token}` } })
    const all = lines.join('\n')
    for (const secret of ['andrea has a long password', 'wrong password here!', token, 'scrypt$', 'hc_session']) assert.ok(!all.includes(secret), secret)
    assert.ok(lines.some((l) => /login_failed/.test(l)), 'failures are audited')
  } finally { await t.close() }
})

test('POST /auth/password: a live link sets that user\'s password once, ends their sessions and needs no session', async () => {
  /** @type {string[]} */
  const lines = []
  const t = await setup({ log: (l) => lines.push(l) })
  try {
    const old = t.tokenOf(await t.login('andrea', 'andrea has a long password'))
    const { token } = await t.links.issue(2)
    const short = await t.call('POST', '/auth/password', { body: { token, password: 'short' } })
    assert.deepEqual([short.status, short.body], [400, { error: 'invalid_password', field: 'password' }])
    assert.equal(t.linkStore.links.size, 1, 'a refused password leaves the link usable')

    const done = await t.call('POST', '/auth/password', { body: { token, password: 'a completely new password' } })
    assert.deepEqual([done.status, done.text], [204, ''])
    assert.equal(done.headers['set-cookie'], undefined, 'it does not sign anybody in')
    assert.equal((await t.call('GET', '/auth/session', { headers: { cookie: `hc_session=${old}` } })).status, 401, 'the old session ended')
    assert.equal((await t.login('andrea', 'andrea has a long password')).status, 401, 'the old password is gone')
    assert.equal((await t.login('andrea', 'a completely new password')).status, 200)
    assert.equal((await t.login('owner', PW)).status, 200, 'nobody else changed')

    const again = await t.call('POST', '/auth/password', { body: { token, password: 'yet another password!' } })
    assert.deepEqual([again.status, again.body], [410, { error: 'invalid_link' }], 'used once')
    assert.equal((await t.login('andrea', 'a completely new password')).status, 200)
    assert.ok(!lines.join('\n').includes(token) && !lines.join('\n').includes('a completely new password'), 'neither the link nor a password is logged')
    assert.ok(lines.some((l) => l.includes('"password_set_by_link"') && l.includes('"andrea"')))
  } finally { await t.close() }
})

test('POST /auth/password refusals: an expired, unknown or malformed link is the same 410; the shape, the header and the address budget are checked', async () => {
  const t = await setup({ addressLimit: 6 })
  try {
    const { token } = await t.links.issue(2)
    const pw = 'a completely new password'
    for (const bad of ['', 'hcp_', token.slice(0, -1), `hcp_${'A'.repeat(43)}`, token.replace('hcp_', 'hct_')]) {
      const r = await t.call('POST', '/auth/password', { body: { token: bad, password: pw } })
      assert.deepEqual([r.status, r.body], [410, { error: 'invalid_link' }], bad)
    }
    assert.equal((await t.call('POST', '/auth/password', { body: { token: 'hcp_x', password: pw } })).status, 410, 'the sixth attempt of this address')
    assert.equal((await t.call('POST', '/auth/password', { body: { token, password: pw } })).status, 429, 'the per-address budget of the login, even for a live link')
    assert.equal((await t.login('andrea', 'andrea has a long password')).status, 429, 'shared with the login')
    assert.equal(t.linkStore.links.size, 1, 'the link was not used')
    t.clock.t += 48 * 3_600_000
    const expired = await t.call('POST', '/auth/password', { body: { token, password: pw } })
    assert.deepEqual([expired.status, expired.body], [410, { error: 'invalid_link' }], 'expired (a new window of the budget by then)')
  } finally { await t.close() }
  const u = await setup()
  try {
    for (const body of [{}, { token: 'x' }, { token: 1, password: 'x' }, { token: 'x', password: 'y', extra: 1 }, []]) {
      assert.deepEqual((await u.call('POST', '/auth/password', { body })).body, { error: 'bad_request' }, JSON.stringify(body))
    }
    assert.equal((await u.call('POST', '/auth/password', { body: { token: 'x', password: 'y' }, headers: { 'x-hc-auth': undefined } })).status, 403)
    assert.equal((await u.call('POST', '/auth/password', { body: { token: 'x', password: 'y' }, headers: { origin: 'https://evil.example' } })).status, 403)
    assert.equal((await u.call('GET', '/auth/password')).status, 405)
    assert.equal((await u.call('POST', '/auth/password', { raw: '{}', headers: { 'content-type': 'text/plain' } })).status, 415)
  } finally { await u.close() }
})
