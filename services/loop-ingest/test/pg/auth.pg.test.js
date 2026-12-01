/**
 * The login on a real Postgres with the real migrations (sql/023_auth.sql): the upgrade of a database that already ran
 * 001-022, the session store (a hash, never the token; expiry; cascade), set-password revoking sessions, the login
 * routes over real rows, and the operator script. Skips without TEST_DATABASE_URL (see pg-helper.js).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable, Writable } from 'node:stream'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate } from '../../src/db.js'
import { CORE_MIGRATIONS, OPTIONAL_MIGRATIONS, runMigrations } from '../../src/migrations.js'
import { createAuthStore } from '../../src/auth-db.js'
import { createAuthService, hashToken } from '../../src/sessions.js'
import { createAuthRoutes } from '../../src/auth-routes.js'
import { verifyPassword } from '../../src/password.js'
import { run } from '../../scripts/user.js'
import { FAST_SCRYPT } from '../auth-helper.js'

const quiet = () => {}
const readSql = (/** @type {string} */ f) => readFile(new URL(`../../sql/${f}`, import.meta.url), 'utf8')
const DAY = 86_400_000

/** @typedef {import('../../src/db.js').Pool} Pool @typedef {Awaited<ReturnType<typeof freshDatabase>>} FreshDb */
/** @param {(pool: Pool, db: FreshDb) => Promise<void>} fn */
async function withDb (fn) {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  try { await fn(pool, db) } finally { await pool.end(); await db.drop() }
}

test('upgrade: a database that ran 001-022 gains password_hash (NULL for everyone) and app_session; nothing else changes; a second boot runs nothing', { skip }, () => withDb(async (pool) => {
  await runMigrations(pool, {
    // every core file before the login: the later ones build on its tables (sql/028 alters app_session)
    core: CORE_MIGRATIONS.filter((f) => f < '023_auth.sql'),
    optional: OPTIONAL_MIGRATIONS,
    readSql, log: quiet
  })
  assert.equal((await pool.query("SELECT to_regclass('app_session') IS NOT NULL AS has")).rows[0].has, false)
  await pool.query("INSERT INTO app_user (username) VALUES ('andrea')")
  await pool.query("INSERT INTO food_log (user_id, date, meal, ref_type, label, amount, unit, kcal) VALUES (2, '2026-10-01', 'breakfast', 'quick', 'Coffee', 1, 'serving', 5)")
  /** @type {string[]} */
  const events = []
  assert.deepEqual(await migrate(pool, (l) => events.push(JSON.parse(l).file)), { food: true, settings: true, profile: true, journal: true, documents: true, garmin: true })
  assert.deepEqual(events, CORE_MIGRATIONS.filter((f) => f >= '023_auth.sql'), 'only the files it had not run, in order')
  assert.equal(events[0], '023_auth.sql')
  const users = (await pool.query('SELECT id, username, password_hash FROM app_user ORDER BY id')).rows
  assert.deepEqual(users.map((u) => [Number(u.id), u.username, u.password_hash]), [[1, 'owner', null], [2, 'andrea', null]])
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM food_log WHERE user_id = 2')).rows[0].n, 1)
  assert.equal(await createAuthStore(pool).anyPassword(), false, 'an upgraded install is in open mode')
  /** @type {string[]} */
  const again = []
  await migrate(pool, (l) => again.push(l))
  assert.deepEqual(again, [])
}))

test('session store: only the SHA-256 is stored, expiry is honoured, last-seen moves, expired rows are deleted, a user delete cascades', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  const store = createAuthStore(pool)
  const added = await store.addUser('andrea')
  assert.ok(added && added.id === 2)
  assert.equal(await store.addUser('andrea'), null, 'a taken username')
  const now = new Date('2030-01-10T12:00:00Z')
  const token = Buffer.alloc(32, 7)
  const tokenHash = hashToken(token.toString('base64url'))
  await store.insertSession({ tokenHash, userId: 2, now, expiresAt: new Date(now.getTime() + 30 * DAY) })

  const row = (await pool.query('SELECT token_hash, user_id, created_at, last_seen_at, expires_at FROM app_session')).rows[0]
  assert.equal(Buffer.compare(row.token_hash, tokenHash), 0, 'the stored value is the hash')
  assert.notEqual(Buffer.compare(row.token_hash, token), 0, 'never the token itself')
  assert.equal(row.token_hash.length, 32)
  assert.equal(new Date(row.expires_at).getTime() - new Date(row.created_at).getTime(), 30 * DAY)
  assert.equal(new Date(row.last_seen_at).getTime(), now.getTime())

  assert.deepEqual(await store.findSession(tokenHash, new Date(now.getTime() + DAY)), { userId: 2, username: 'andrea', admin: false, sharing: false, lastSeenAt: now, viewing: null })
  assert.equal(await store.findSession(hashToken(Buffer.alloc(32, 8).toString('base64url')), now), null, 'an unknown token')
  assert.equal(await store.findSession(tokenHash, new Date(now.getTime() + 30 * DAY)), null, 'expired at its end')
  const later = new Date(now.getTime() + 2 * DAY)
  await store.touchSession(tokenHash, later)
  assert.equal((await store.findSession(tokenHash, later))?.lastSeenAt.getTime(), later.getTime())
  assert.equal((await pool.query('SELECT expires_at FROM app_session')).rows[0].expires_at.getTime(), now.getTime() + 30 * DAY, 'the end never moves')

  assert.equal(await store.deleteExpired(new Date(now.getTime() + DAY)), 0)
  assert.equal(await store.deleteExpired(new Date(now.getTime() + 31 * DAY)), 1)
  await store.insertSession({ tokenHash, userId: 2, now, expiresAt: new Date(now.getTime() + 30 * DAY) })
  assert.equal(await store.deleteSession(tokenHash), true)
  assert.equal(await store.deleteSession(tokenHash), false)

  await store.insertSession({ tokenHash, userId: 2, now, expiresAt: new Date(now.getTime() + 30 * DAY) })
  await pool.query('DELETE FROM app_user WHERE id = 2')
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM app_session')).rows[0].n, 0, 'deleting a user deletes their sessions')

  await assert.rejects(() => pool.query("INSERT INTO app_session (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES ('\\x00'::bytea, 1, now(), now(), now() + interval '1 day')"), /check/i, 'a hash is 32 bytes')
  await assert.rejects(() => pool.query("INSERT INTO app_session (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES (decode(repeat('ab', 32), 'hex'), 99, now(), now(), now() + interval '1 day')"), /foreign key/i)
  await assert.rejects(() => store.setPassword(0, 'x'), /user id/)
}))

test('set-password stores a scrypt string (not the password), ends that user\'s sessions only, and flips open mode', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  const store = createAuthStore(pool)
  const auth = createAuthService({ store, log: quiet, params: FAST_SCRYPT })
  await store.addUser('andrea')
  assert.equal(await store.anyPassword(), false)
  assert.equal(await auth.setPassword('owner', 'owner has a long password'), true)
  assert.equal(await store.anyPassword(), true)
  assert.equal(await auth.setPassword('nobody', 'owner has a long password'), false)
  await assert.rejects(() => auth.setPassword('owner', 'short'), RangeError)

  const stored = (await pool.query("SELECT password_hash FROM app_user WHERE username = 'owner'")).rows[0].password_hash
  assert.match(stored, /^scrypt\$N=1024,r=8,p=1\$/)
  assert.ok(!stored.includes('owner has a long password'))
  assert.equal(await verifyPassword('owner has a long password', stored), true)
  assert.equal((await pool.query("SELECT password_hash FROM app_user WHERE username = 'andrea'")).rows[0].password_hash, null)

  await auth.setPassword('andrea', 'andrea has a long password')
  const now = new Date()
  for (const [uid, fill] of [[1, 1], [2, 2]]) await store.insertSession({ tokenHash: Buffer.alloc(32, fill), userId: uid, now, expiresAt: new Date(now.getTime() + DAY) })
  assert.equal(await auth.setPassword('andrea', 'a brand new password!'), true)
  const left = (await pool.query('SELECT user_id FROM app_session')).rows.map((r) => Number(r.user_id))
  assert.deepEqual(left, [1], 'only andrea\'s sessions were ended')
  assert.deepEqual((await store.listUsers()).map((u) => [u.username, u.hasPassword]), [['owner', true], ['andrea', true]])
}))

/** The /auth routes over real rows. @param {Pool} pool */
async function authServer (pool) {
  const store = createAuthStore(pool)
  const auth = createAuthService({ store, log: quiet, params: FAST_SCRYPT })
  const routes = createAuthRoutes({ auth, log: quiet })
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(/** @type {string} */ (req.url), 'http://localhost')))) { res.writeHead(404); res.end() } })
  await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)))
  const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
  /** @param {string} method @param {string} path @param {{ body?: unknown, cookie?: string }} [o] */
  const call = async (method, path, { body, cookie } = {}) => {
    /** @type {Record<string, string>} */
    const headers = { 'x-hc-auth': '1' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (cookie) headers.cookie = cookie
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0], body: text ? JSON.parse(text) : null }
  }
  return { store, auth, call, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('login over real rows: sign in, session, wrong password, logout, and a password change ends the session', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  const s = await authServer(pool)
  try {
    assert.deepEqual((await s.call('GET', '/auth/session')).body, { open: true }, 'no password yet = open')
    await s.auth.setPassword('owner', 'owner has a long password')
    assert.equal((await s.call('GET', '/auth/session')).status, 401, 'login required once a password exists')
    assert.equal((await s.call('POST', '/auth/login', { body: { username: 'owner', password: 'wrong password here!' } })).status, 401)
    const ok = await s.call('POST', '/auth/login', { body: { username: 'Owner', password: 'owner has a long password' } })
    assert.deepEqual([ok.status, ok.body], [200, { username: 'owner' }])
    assert.deepEqual((await s.call('GET', '/auth/session', { cookie: ok.cookie })).body, { open: false, username: 'owner', admin: true, sharing: false, viewing: null })
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM app_session')).rows[0].n, 1)
    assert.equal((await s.call('POST', '/auth/logout', { cookie: ok.cookie })).status, 204)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM app_session')).rows[0].n, 0)
    const again = await s.call('POST', '/auth/login', { body: { username: 'owner', password: 'owner has a long password' } })
    await s.auth.setPassword('owner', 'a brand new password!')
    assert.equal((await s.call('GET', '/auth/session', { cookie: again.cookie })).status, 401)
  } finally { await s.close() }
}))

/** An in-memory output stream. */
function sink () {
  /** @type {string[]} */
  const chunks = []
  const stream = new Writable({ write (chunk, _enc, cb) { chunks.push(String(chunk)); cb() } })
  return Object.assign(stream, { text: () => chunks.join('') })
}

test('scripts/user.js: add, list, set-password (piped, never echoed, sessions revoked), and the refusals', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  const PW = 'andrea has a long password'
  /** @param {string[]} argv @param {string} [input] */
  async function user (argv, input = '') {
    const stdout = sink(); const stderr = sink()
    const code = await run(argv, { pool, stdin: Readable.from([input]), stdout, stderr, params: FAST_SCRYPT })
    return { code, out: stdout.text(), err: stderr.text() }
  }
  const added = await user(['add', 'Andrea'])
  assert.equal(added.code, 0)
  assert.match(added.out, /created user andrea \(id 2\) without a password/)
  assert.equal((await user(['add', 'andrea'])).code, 1)
  assert.equal((await user(['add', 'bad name'])).code, 2)
  assert.equal((await user(['add'])).code, 2)

  let list = await user(['list'])
  assert.equal(list.code, 0)
  assert.match(list.out, /^username\tpassword\tcreated\tadmin\tshares\nowner\tnot set\t\d{4}-\d\d-\d\d\tyes\tno\nandrea\tnot set\t\d{4}-\d\d-\d\d\tno\tno\n$/)

  // a password as an argument is refused without being echoed
  const asArg = await user(['set-password', 'andrea', PW])
  assert.equal(asArg.code, 2)
  assert.ok(!(asArg.out + asArg.err).includes(PW))
  assert.equal((await pool.query("SELECT password_hash FROM app_user WHERE username = 'andrea'")).rows[0].password_hash, null)

  const short = await user(['set-password', 'andrea'], 'short\n')
  assert.equal(short.code, 2)
  assert.match(short.err, /12 to 256/)
  assert.equal((await user(['set-password', 'ghost'], PW + '\n')).code, 1)

  const store = createAuthStore(pool)
  await store.insertSession({ tokenHash: Buffer.alloc(32, 5), userId: 2, now: new Date(), expiresAt: new Date(Date.now() + DAY) })
  const set = await user(['set-password', 'andrea'], PW + '\r\n')
  assert.equal(set.code, 0)
  assert.match(set.out, /password set for andrea; their open sessions were ended/)
  assert.match(set.out, /first password: the page now needs a login/)
  assert.ok(!(set.out + set.err).includes(PW), 'the password is never printed')
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM app_session')).rows[0].n, 0, 'sessions revoked')
  const hash = (await pool.query("SELECT password_hash FROM app_user WHERE username = 'andrea'")).rows[0].password_hash
  assert.equal(await verifyPassword(PW, hash), true, 'the trailing line ending is not part of the password')

  list = await user(['list'])
  assert.match(list.out, /andrea\tset\t/)
  assert.ok(!list.out.includes('scrypt'), 'list never shows a hash')
  const second = await user(['set-password', 'owner'], 'owner has a long password')
  assert.ok(!second.out.includes('first password'))
  assert.equal((await user(['help-me'])).code, 2)
  assert.equal((await user(['--help'])).code, 0)
}))

test('scripts/user.js as a process: DATABASE_URL, a piped password, exit codes, nothing secret on stdout / stderr', { skip }, () => withDb(async (_pool, db) => {
  const pool = createPool(db.url, { log: quiet })
  try {
    await migrate(pool, quiet)
    const script = fileURLToPath(new URL('../../scripts/user.js', import.meta.url))
    /** @param {string[]} args @param {string} [input] @returns {Promise<{ code: number | null, out: string, err: string }>} */
    const exec = (args, input) => new Promise((resolve) => {
      const child = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH, DATABASE_URL: db.url }, stdio: ['pipe', 'pipe', 'pipe'] })
      let out = ''; let err = ''
      child.stdout.on('data', (c) => { out += c })
      child.stderr.on('data', (c) => { err += c })
      child.on('close', (code) => resolve({ code, out, err }))
      child.stdin.end(input ?? '')
    })
    assert.equal((await exec(['add', 'andrea'])).code, 0)
    const PW = 'a piped password, long enough'
    const set = await exec(['set-password', 'andrea'], PW + '\n')
    assert.equal(set.code, 0, set.err)
    assert.ok(!(set.out + set.err).includes(PW))
    const hash = (await pool.query("SELECT password_hash FROM app_user WHERE username = 'andrea'")).rows[0].password_hash
    assert.equal(await verifyPassword(PW, hash), true)
    assert.match(hash, /^scrypt\$N=65536,r=8,p=1\$/, 'the real script uses the default (strong) parameters')
    const noDb = await new Promise((resolve) => {
      const child = spawn(process.execPath, [script, 'list'], { env: { PATH: process.env.PATH }, stdio: 'ignore' })
      child.on('close', resolve)
    })
    assert.equal(noDb, 1, 'no database settings: a clear failure')
  } finally { await pool.end() }
}))
