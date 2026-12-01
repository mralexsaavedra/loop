/**
 * The admin routes (src/admin-routes.js) over a real HTTP server with in-memory stores: who may use them (a signed-in
 * admin's session and nothing else), every route's success and refusals, and what a delete does. The same operations
 * over real rows are in test/pg/admin-routes.pg.test.js. Synthetic data only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAuthService } from '../src/sessions.js'
import { createAdminRoutes } from '../src/admin-routes.js'
import { hashMachineToken, isMachineToken } from '../src/machine-tokens.js'
import { createPasswordLinks, isPasswordLink } from '../src/password-links.js'
import { memoryAuthStore, memoryLinkStore, FAST_SCRYPT } from './auth-helper.js'

const PW = { owner: 'owner has a long password', andrea: 'andrea has a long password', maria: 'maria has a long password' }

function memoryTokens () {
  /** @type {{ id: number, userId: number, tokenHash: Buffer, label: string, createdAt: Date, lastUsedAt: Date | null, revokedAt: Date | null }[]} */
  const rows = []
  return {
    rows,
    /** @param {{ userId: number, tokenHash: Buffer, label: string }} t */
    async add (t) { rows.push({ id: rows.length + 1, ...t, createdAt: new Date('2030-01-02T00:00:00Z'), lastUsedAt: null, revokedAt: null }); return { id: rows.length } },
    /** @param {number} userId */
    async listForUser (userId) { return rows.filter((r) => r.userId === userId).map(({ tokenHash: _h, userId: _u, ...rest }) => rest) },
    /** @param {number} id @param {Date} now @returns {Promise<'revoked' | 'already' | 'missing'>} */
    async revoke (id, now) {
      const r = rows.find((x) => x.id === id)
      if (!r) return 'missing'
      if (r.revokedAt) return 'already'
      r.revokedAt = now
      return 'revoked'
    }
  }
}

/** @param {{ folders?: { kind: 'data' | 'files' | 'site', path: string, status: 'removed' | 'absent' | 'refused' | 'failed' }[] }} [o] */
async function setup ({ folders } = {}) {
  const store = memoryAuthStore()
  const tokens = memoryTokens()
  /** @type {string[]} */
  const events = []
  /** @type {number[]} */
  const erased = []
  const auth = createAuthService({ store, log: () => {}, params: FAST_SCRYPT })
  for (const name of ['owner', 'andrea', 'maria']) {
    if (name !== 'owner') await store.addUser(name)
    await auth.setPassword(name, PW[/** @type {keyof typeof PW} */ (name)])
  }
  const eraser = {
    /** @param {number} userId */
    async erase (userId) {
      const i = store.users.findIndex((u) => u.id === userId)
      if (i < 0) return null
      store.users.splice(i, 1)
      erased.push(userId)
      return [{ table: 'food_log', rows: 3 }, { table: 'app_user', rows: 1 }]
    }
  }
  /** @type {any} */
  const rm = folders ? async () => {} : undefined
  const linkStore = memoryLinkStore(store)
  const links = createPasswordLinks({ store: linkStore, now: () => Date.parse('2030-01-10T12:00:00Z'), params: FAST_SCRYPT })
  const routes = createAdminRoutes({ auth, store, tokens, links, eraser, roots: null, rm, log: (l) => events.push(l), now: () => Date.parse('2030-01-10T12:00:00Z') })
  const server = http.createServer(async (req, res) => {
    const url = new URL(/** @type {string} */ (req.url), 'http://localhost')
    if (!(await routes.handle(req, res, url))) { res.writeHead(404); res.end('{"error":"outer"}') }
  })
  await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  /** @param {string} method @param {string} path @param {{ body?: unknown, raw?: string, headers?: Record<string, string | undefined>, as?: string | null }} [opts]
   * @returns {Promise<{ status: number | undefined, headers: http.IncomingHttpHeaders, body: any }>} */
  function call (method, path, { body, raw, headers = {}, as = 'owner' } = {}) {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body))
    /** @type {Record<string, string | number>} */
    const h = { host: `127.0.0.1:${port}`, 'x-hc-admin': '1' }
    if (as) h.cookie = `hc_session=${cookies[as]}`
    if (payload !== undefined) { h['content-type'] = 'application/json'; h['content-length'] = Buffer.byteLength(payload) }
    for (const [k, v] of Object.entries(headers)) { if (v === undefined) delete h[k]; else h[k] = v }
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
        let text = ''
        res.on('data', (c) => { text += c })
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }))
      })
      req.on('error', reject)
      req.end(payload)
    })
  }
  /** @type {Record<string, string>} */
  const cookies = {}
  for (const name of ['owner', 'andrea']) cookies[name] = /** @type {{ token: string }} */ (await auth.login(name, PW[/** @type {keyof typeof PW} */ (name)])).token
  return { store, tokens, events, erased, auth, linkStore, links, call, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('only a signed-in admin: no session 401, a session that is not an admin 403, the header and the path are checked first', async () => {
  const t = await setup()
  try {
    const every = /** @type {[string, string, unknown][]} */ ([
      ['GET', '/admin/users', undefined], ['POST', '/admin/users', { username: 'x' }], ['PUT', '/admin/users/maria', { username: 'x' }],
      ['DELETE', '/admin/users/maria', { confirm: 'maria' }], ['GET', '/admin/users/maria/tokens', undefined],
      ['POST', '/admin/users/maria/tokens', { label: '' }], ['DELETE', '/admin/tokens/1', undefined],
      ['POST', '/admin/users/maria/password-link', undefined]
    ])
    for (const [method, path, body] of every) {
      const none = await t.call(method, path, { body, as: null })
      assert.deepEqual([none.status, none.body], [401, { error: 'unauthenticated' }], `${method} ${path} without a session`)
      const plain = await t.call(method, path, { body, as: 'andrea' })
      assert.deepEqual([plain.status, plain.body], [403, { error: 'forbidden' }], `${method} ${path} as a user who is not an admin`)
      assert.equal((await t.call(method, path, { body, headers: { 'x-hc-admin': undefined } })).status, 403, `${method} ${path} without the header`)
      assert.equal((await t.call(method, path, { body, headers: { host: 'evil.example' } })).status, 421, `${method} ${path} with a foreign Host`)
    }
    assert.equal(t.store.users.length, 3, 'nothing changed')
    assert.equal(t.tokens.rows.length, 0)
    assert.equal(t.linkStore.links.size, 0)
    assert.deepEqual(t.erased, [])
    assert.deepEqual(t.events, [])
    assert.equal((await t.call('GET', '/admin/nothing')).status, 404)
    const wrong = await t.call('PATCH', '/admin/users')
    assert.deepEqual([wrong.status, wrong.headers.allow], [405, 'GET, POST'])
    assert.equal((await t.call('GET', '/other')).body.error, 'outer', 'other paths are not handled here')
  } finally { await t.close() }
})

test('the role is read on every request: an admin who is turned off loses the routes at once, and a new admin gets them', async () => {
  const t = await setup()
  try {
    assert.equal((await t.call('GET', '/admin/users')).status, 200)
    t.store.users[1].admin = true
    t.store.users[0].admin = false
    assert.equal((await t.call('GET', '/admin/users')).status, 403)
    assert.equal((await t.call('GET', '/admin/users', { as: 'andrea' })).status, 200)
  } finally { await t.close() }
})

test('open mode (no password exists) has no admin: 403 login_required', async () => {
  const store = memoryAuthStore()
  const auth = createAuthService({ store, log: () => {}, params: FAST_SCRYPT })
  const routes = createAdminRoutes({ auth, store, tokens: memoryTokens(), links: { issue: async () => { throw new Error('never') } }, eraser: { erase: async () => null }, roots: null, log: () => {} })
  /** @type {{ status?: number, body?: string }} */
  const got = {}
  const res = /** @type {any} */ ({ headersSent: false, writeHead (/** @type {number} */ s) { got.status = s }, end (/** @type {string} */ b) { got.body = b }, on () {} })
  const req = /** @type {any} */ ({ method: 'GET', headers: { host: 'localhost', 'x-hc-admin': '1' }, resume () {} })
  assert.equal(await routes.handle(req, res, new URL('http://localhost/admin/users')), true)
  assert.deepEqual([got.status, got.body], [403, '{"error":"login_required"}'])
})

test('a write from another origin is refused; a body must be JSON with exactly its keys', async () => {
  const t = await setup()
  try {
    const cross = await t.call('POST', '/admin/users', { body: { username: 'x' }, headers: { origin: 'https://evil.example' } })
    assert.deepEqual([cross.status, cross.body], [403, { error: 'forbidden_origin' }])
    assert.equal((await t.call('POST', '/admin/users', { raw: '{"username":"x"}', headers: { 'content-type': 'text/plain' } })).status, 415)
    assert.deepEqual((await t.call('POST', '/admin/users', { raw: '{' })).body, { error: 'bad_json' })
    for (const body of [{}, { username: 1 }, { username: 'x', admin: true }, ['x'], null]) {
      assert.deepEqual((await t.call('POST', '/admin/users', { body })).body, { error: 'bad_request' }, JSON.stringify(body))
    }
    assert.equal((await t.call('POST', '/admin/users', { raw: JSON.stringify({ username: 'x'.repeat(20_000) }) })).status, 413)
    assert.equal(t.store.users.length, 3)
  } finally { await t.close() }
})

test('GET /admin/users lists everyone without a hash or an id; POST adds a user without a password', async () => {
  const t = await setup()
  try {
    t.store.users[1].sharing = true
    const list = await t.call('GET', '/admin/users')
    assert.equal(list.status, 200)
    assert.equal(list.headers['cache-control'], 'no-store')
    assert.deepEqual(list.body.users.map((/** @type {any} */ u) => [u.username, u.hasPassword, u.admin, u.sharing, u.owner, u.self]),
      [['owner', true, true, false, true, true], ['andrea', true, false, true, false, false], ['maria', true, false, false, false, false]])
    assert.deepEqual(Object.keys(list.body.users[0]).sort(), ['admin', 'created', 'hasPassword', 'owner', 'self', 'sharing', 'username'])

    const added = await t.call('POST', '/admin/users', { body: { username: 'Pedro' } })
    assert.deepEqual([added.status, added.body], [201, { username: 'pedro' }])
    const pedro = t.store.users.find((u) => u.username === 'pedro')
    assert.deepEqual([pedro?.passwordHash, pedro?.admin, pedro?.sharing], [null, false, false])
    assert.deepEqual((await t.call('POST', '/admin/users', { body: { username: 'pedro' } })).body, { error: 'username_taken', field: 'username' })
    assert.deepEqual((await t.call('POST', '/admin/users', { body: { username: 'bad name' } })).body, { error: 'invalid_username', field: 'username' })
    assert.deepEqual(t.events.map((e) => JSON.parse(e)), [{ event: 'admin_user_added', by: 'owner', username: 'pedro' }])
  } finally { await t.close() }
})

test('PUT /admin/users/<name> renames: only the name changes; taken, invalid and unknown are refused', async () => {
  const t = await setup()
  try {
    const ok = await t.call('PUT', '/admin/users/maria', { body: { username: 'Mary' } })
    assert.deepEqual([ok.status, ok.body], [200, { username: 'mary' }])
    assert.deepEqual(t.store.users.map((u) => [u.id, u.username]), [[1, 'owner'], [2, 'andrea'], [3, 'mary']])
    assert.deepEqual((await t.call('PUT', '/admin/users/mary', { body: { username: 'andrea' } })).body, { error: 'username_taken', field: 'username' })
    assert.deepEqual((await t.call('PUT', '/admin/users/mary', { body: { username: 'a b' } })).body, { error: 'invalid_username', field: 'username' })
    for (const path of ['/admin/users/maria', '/admin/users/Mary', '/admin/users/%ZZ', '/admin/users/a%2Fb']) {
      assert.equal((await t.call('PUT', path, { body: { username: 'zed' } })).status, 404, path)
    }
    assert.equal((await t.call('PUT', '/admin/users/mary', { body: { username: 'mary' } })).status, 200, 'the same name is no change')
    assert.deepEqual(t.events.map((e) => JSON.parse(e)), [{ event: 'admin_user_renamed', by: 'owner', from: 'maria', to: 'mary' }])
    assert.equal((await t.call('GET', '/admin/users')).status, 200, 'an admin can rename themselves and stays signed in')
    assert.equal((await t.call('PUT', '/admin/users/owner', { body: { username: 'boss' } })).status, 200)
    assert.equal((await t.call('GET', '/admin/users')).body.users[0].username, 'boss')
  } finally { await t.close() }
})

test('DELETE /admin/users/<name>: needs the name again; never user 1, never yourself; reports folders left to remove by hand', async () => {
  const t = await setup()
  try {
    assert.deepEqual((await t.call('DELETE', '/admin/users/maria', { body: { confirm: 'mari' } })).body, { error: 'confirmation_mismatch', field: 'confirm' })
    assert.deepEqual((await t.call('DELETE', '/admin/users/maria', { body: {} })).body, { error: 'bad_request' })
    assert.deepEqual((await t.call('DELETE', '/admin/users/owner', { body: { confirm: 'owner' } })).body, { error: 'owner_never_deleted' })
    t.store.users[1].admin = true
    const self = await t.call('DELETE', '/admin/users/andrea', { body: { confirm: 'andrea' }, as: 'andrea' })
    assert.deepEqual([self.status, self.body], [403, { error: 'cannot_delete_self' }])
    assert.deepEqual((await t.call('DELETE', '/admin/users/owner', { body: { confirm: 'owner' }, as: 'andrea' })).body, { error: 'owner_never_deleted' }, 'also for another admin')
    assert.equal((await t.call('DELETE', '/admin/users/nobody', { body: { confirm: 'nobody' } })).status, 404)
    assert.deepEqual(t.erased, [], 'nothing was deleted so far')

    const done = await t.call('DELETE', '/admin/users/maria', { body: { confirm: 'maria' } })
    assert.deepEqual([done.status, done.body], [200, { deleted: 'maria', manual: [] }])
    assert.deepEqual(t.erased, [3])
    assert.deepEqual(t.store.users.map((u) => u.username), ['owner', 'andrea'])
    assert.deepEqual(JSON.parse(t.events[0]), { event: 'admin_user_deleted', by: 'owner', username: 'maria', userId: 3, rows: 4, manual: [] })
    assert.equal((await t.call('DELETE', '/admin/users/maria', { body: { confirm: 'maria' } })).status, 404, 'gone')
  } finally { await t.close() }
})

test('tokens: POST answers the token once and stores only its hash; GET never shows it; DELETE revokes', async () => {
  const t = await setup()
  try {
    const made = await t.call('POST', '/admin/users/andrea/tokens', { body: { label: 'iPhone' } })
    assert.equal(made.status, 201)
    assert.deepEqual(Object.keys(made.body).sort(), ['id', 'token'])
    assert.ok(isMachineToken(made.body.token))
    assert.equal(t.tokens.rows.length, 1)
    assert.deepEqual([t.tokens.rows[0].userId, t.tokens.rows[0].label], [2, 'iPhone'])
    assert.ok(t.tokens.rows[0].tokenHash.equals(hashMachineToken(made.body.token)), 'only the hash is stored')
    assert.ok(!t.events.join('\n').includes(made.body.token), 'the token is never logged')
    assert.deepEqual(JSON.parse(t.events[0]), { event: 'admin_token_added', by: 'owner', username: 'andrea', tokenId: 1 })

    for (const label of ['x'.repeat(65), 'a\tb', 'a\nb']) {
      assert.deepEqual((await t.call('POST', '/admin/users/andrea/tokens', { body: { label } })).body, { error: 'invalid_label', field: 'label' })
    }
    assert.equal((await t.call('POST', '/admin/users/nobody/tokens', { body: { label: '' } })).status, 404)
    assert.equal(t.tokens.rows.length, 1)

    const list = await t.call('GET', '/admin/users/andrea/tokens')
    assert.deepEqual(list.body, { tokens: [{ id: 1, label: 'iPhone', created: '2030-01-02T00:00:00.000Z', lastUsed: null, revoked: null }] })
    assert.deepEqual((await t.call('GET', '/admin/users/maria/tokens')).body, { tokens: [] }, 'another user sees none of them')

    assert.equal((await t.call('DELETE', '/admin/tokens/1')).status, 204)
    assert.equal(t.tokens.rows[0].revokedAt?.toISOString(), '2030-01-10T12:00:00.000Z')
    assert.equal((await t.call('DELETE', '/admin/tokens/1')).status, 204, 'already revoked is done')
    assert.equal(t.tokens.rows[0].revokedAt?.toISOString(), '2030-01-10T12:00:00.000Z', 'the first date stays')
    assert.equal((await t.call('DELETE', '/admin/tokens/9')).status, 404)
    for (const path of ['/admin/tokens/0', '/admin/tokens/abc', '/admin/tokens/12345678901234567']) assert.equal((await t.call('DELETE', path)).status, 404, path)
  } finally { await t.close() }
})

test('POST /admin/users/<name>/password-link: a one-time link token, 48 hours, replacing the one that user had; it sets that user\'s password once', async () => {
  const t = await setup()
  try {
    const first = await t.call('POST', '/admin/users/maria/password-link')
    assert.equal(first.status, 201)
    assert.deepEqual(Object.keys(first.body).sort(), ['expires', 'token'])
    assert.ok(isPasswordLink(first.body.token))
    assert.equal(first.body.expires, '2030-01-12T12:00:00.000Z')
    assert.ok(!t.events.join('\n').includes(first.body.token), 'the link is never logged')
    assert.deepEqual(JSON.parse(t.events[0]), { event: 'admin_password_link_issued', by: 'owner', username: 'maria' })
    const second = await t.call('POST', '/admin/users/maria/password-link')
    assert.notEqual(second.body.token, first.body.token)
    assert.equal(t.linkStore.links.size, 1, 'one link per user')
    assert.deepEqual(await t.links.redeem(first.body.token, 'a brand new password'), { ok: false, reason: 'invalid_link' }, 'the replaced link is dead')
    const before = t.store.users.map((u) => u.passwordHash)
    assert.deepEqual(await t.links.redeem(second.body.token, 'a brand new password'), { ok: true, username: 'maria' })
    const after = t.store.users.map((u) => u.passwordHash)
    assert.deepEqual([after[0], after[1]], [before[0], before[1]], 'only maria changed')
    assert.notEqual(after[2], before[2])
    assert.equal((await t.auth.login('maria', 'a brand new password'))?.username, 'maria')
    assert.equal((await t.call('POST', '/admin/users/nobody/password-link')).status, 404)
  } finally { await t.close() }
})
