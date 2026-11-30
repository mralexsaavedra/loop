/**
 * T3, machine tokens per user, on a real Postgres with the real migrations (sql/024_machine_token.sql): the upgrade of a
 * database that ran 001-023, the token store (a hash, never the token; revocation; throttled last-used; cascade), the
 * real HTTP handler with two users' tokens over real rows (every export and document acts for the token's user only;
 * the owner's providers never serve another user), and the operator script over real rows. Skips without TEST_DATABASE_URL.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { readFile } from 'node:fs/promises'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate, insertRawPayload } from '../../src/db.js'
import { CORE_MIGRATIONS, OPTIONAL_MIGRATIONS, runMigrations } from '../../src/migrations.js'
import { createAuthStore } from '../../src/auth-db.js'
import { createMachineTokenStore } from '../../src/machine-token-db.js'
import { newMachineToken, hashMachineToken, createTokenResolver, TOUCH_INTERVAL_MS } from '../../src/machine-tokens.js'
import { createBearerCheck } from '../../src/auth.js'
import { createHandler } from '../../src/server.js'
import { createExportHandler, createStravaExportHandler, createGarminExportHandler } from '../../src/export.js'
import { createAthleteExportHandler } from '../../src/athlete.js'
import { createDocumentRoutes } from '../../src/documents.js'
import { createDocumentStore } from '../../src/documents-db.js'
import { createFilesExportRoutes } from '../../src/files-export.js'
import { upsertActivities } from '../../src/strava-db.js'
import { run } from '../../scripts/user.js'
import { openIdentify } from '../auth-helper.js'

const quiet = () => {}
const readSql = (/** @type {string} */ f) => readFile(new URL(`../../sql/${f}`, import.meta.url), 'utf8')
const ENV = 'p'.repeat(48)

/** @typedef {import('../../src/db.js').Pool} Pool @typedef {Awaited<ReturnType<typeof freshDatabase>>} FreshDb */
/** @param {(pool: Pool, db: FreshDb) => Promise<void>} fn */
async function withDb (fn) {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  try { await fn(pool, db) } finally { await pool.end(); await db.drop() }
}

test('upgrade: a database that ran 001-023 gains machine_token (empty); every row stays; a second boot runs nothing', { skip }, () => withDb(async (pool) => {
  await runMigrations(pool, { core: CORE_MIGRATIONS.filter((f) => f !== '024_machine_token.sql'), optional: OPTIONAL_MIGRATIONS, readSql, log: quiet })
  assert.equal((await pool.query("SELECT to_regclass('machine_token') IS NOT NULL AS has")).rows[0].has, false)
  await pool.query("INSERT INTO app_user (username) VALUES ('andrea')")
  await insertRawPayload(pool, 2, { source: 'health-auto-export', automation: 'a', aggregation: null, period: null, sessionId: null, byteSize: 2, payload: {} })
  /** @type {string[]} */
  const events = []
  await migrate(pool, (l) => events.push(JSON.parse(l).file))
  assert.deepEqual(events, ['024_machine_token.sql'], 'only the new file ran')
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM machine_token')).rows[0].n, 0)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM raw_payload WHERE user_id = 2')).rows[0].n, 1)
  assert.deepEqual((await pool.query('SELECT id FROM app_user ORDER BY id')).rows.map((r) => Number(r.id)), [1, 2])
  /** @type {string[]} */
  const again = []
  await migrate(pool, (l) => again.push(l))
  assert.deepEqual(again, [])
}))

test('token store: only the SHA-256 is stored, revoke is immediate, list shows no secret, last-used is throttled in SQL, a user delete cascades', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  const store = createMachineTokenStore(pool)
  const auth = createAuthStore(pool)
  assert.deepEqual(await auth.addUser('andrea'), { id: 2 })
  const token = newMachineToken()
  const hash = hashMachineToken(token)
  const { id } = await store.add({ userId: 2, tokenHash: hash, label: 'phone' })
  const stored = (await pool.query('SELECT * FROM machine_token')).rows
  assert.equal(stored.length, 1)
  assert.equal(Buffer.compare(stored[0].token_hash, hash), 0, 'the stored value is the hash')
  assert.ok(!JSON.stringify(stored).includes(token), 'the token itself is stored nowhere')
  assert.deepEqual([stored[0].last_used_at, stored[0].revoked_at], [null, null])

  assert.deepEqual(await store.findActive(hash), { id, userId: 2, lastUsedAt: null })
  assert.equal(await store.findActive(hashMachineToken(newMachineToken())), null)

  // last-used: written when never set, then not again within the interval, then again after it
  const t0 = new Date('2030-01-01T00:00:00Z')
  await store.touch(id, t0, TOUCH_INTERVAL_MS)
  assert.equal((await store.findActive(hash))?.lastUsedAt?.getTime(), t0.getTime())
  await store.touch(id, new Date(t0.getTime() + TOUCH_INTERVAL_MS - 1), TOUCH_INTERVAL_MS)
  assert.equal((await store.findActive(hash))?.lastUsedAt?.getTime(), t0.getTime(), 'not rewritten within the interval')
  const t1 = new Date(t0.getTime() + TOUCH_INTERVAL_MS)
  await store.touch(id, t1, TOUCH_INTERVAL_MS)
  assert.equal((await store.findActive(hash))?.lastUsedAt?.getTime(), t1.getTime())

  assert.deepEqual((await store.listForUser(2)).map((t) => [t.id, t.label, t.revokedAt]), [[id, 'phone', null]])
  assert.ok(!JSON.stringify(await store.listForUser(2)).includes(hash.toString('hex')))
  assert.deepEqual(await store.listForUser(1), [])

  const when = new Date('2030-02-02T00:00:00Z')
  assert.equal(await store.revoke(id, when), 'revoked')
  assert.equal(await store.findActive(hash), null, 'a revoked token is no token')
  assert.equal(await store.revoke(id, new Date('2031-01-01T00:00:00Z')), 'already')
  assert.equal((await store.listForUser(2))[0].revokedAt?.getTime(), when.getTime(), 'the first revocation date stays')
  assert.equal(await store.revoke(999, when), 'missing')

  await assert.rejects(() => store.add({ userId: 2, tokenHash: hash, label: '' }), /unique|duplicate/i)
  await assert.rejects(() => store.add({ userId: 99, tokenHash: hashMachineToken(newMachineToken()), label: '' }), /foreign key/i)
  await assert.rejects(() => store.add({ userId: 2, tokenHash: hashMachineToken(newMachineToken()), label: 'x'.repeat(65) }), /check/i)
  await assert.rejects(() => pool.query("INSERT INTO machine_token (user_id, token_hash) VALUES (1, '\\x00'::bytea)"), /check/i, 'a hash is 32 bytes')
  await assert.rejects(() => store.add({ userId: 0, tokenHash: hash, label: '' }), /user id/)

  await store.add({ userId: 2, tokenHash: hashMachineToken(newMachineToken()), label: '' })
  await pool.query('DELETE FROM app_user WHERE id = 2')
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM machine_token')).rows[0].n, 0, 'deleting a user deletes their tokens')
}))

/** The real handler over real rows, with the Strava / Garmin sync and the annotator spied. */
async function liveStack (/** @type {Pool} */ pool) {
  /** @type {string[]} */
  const events = []
  const checkBearer = createBearerCheck(ENV, { log: quiet, resolveToken: createTokenResolver({ store: createMachineTokenStore(pool), log: quiet }) })
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-t3pg-'))
  fs.mkdirSync(path.join(dataDir, 'extract'))
  fs.writeFileSync(path.join(dataDir, 'extract', 'weight.csv'), 'date,value,source\n2030-01-01,70,x\n')
  const server = http.createServer(createHandler({
    token: ENV,
    checkBearer,
    maxBodyBytes: 1_000_000,
    pool,
    ping: async () => {},
    insertRawPayload,
    syncStatus: { health: () => ({}) },
    identify: openIdentify,
    stravaEnabled: true,
    stravaSync: { runOnce: async () => { events.push('sync.strava'); return { count: 1 } } },
    garminEnabled: true,
    garminSync: { runOnce: async () => { events.push('sync.garmin'); return { count: 1 } } },
    garminAvailable: () => true,
    foodRoutes: { handle: async () => false },
    documentRoutes: createDocumentRoutes({ store: createDocumentStore(pool), checkBearer, log: quiet }),
    filesExportRoutes: createFilesExportRoutes({ available: () => true, dataDir, siteDir: dataDir, checkBearer, log: (l) => events.push(`files:${JSON.parse(l).event}`) }),
    syncRoutes: { handleSync: async () => {}, handleStatus: async () => {} },
    handleExport: createExportHandler({ pool, token: ENV, checkBearer, log: quiet }),
    handleStravaExport: createStravaExportHandler({ pool, token: ENV, checkBearer, log: quiet }),
    handleAthleteExport: createAthleteExportHandler({ pool, token: ENV, checkBearer, log: quiet }),
    handleGarminExport: createGarminExportHandler({ pool, token: ENV, configured: true, available: () => true, checkBearer, log: quiet })
  }))
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)))
  const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
  return {
    events,
    close: () => { fs.rmSync(dataDir, { recursive: true, force: true }); return new Promise((r) => server.close(r)) },
    /** @param {string} method @param {string} p @param {string} token @param {unknown} [body] @param {Record<string, string>} [extra] */
    async call (method, p, token, body, extra = {}) {
      const res = await fetch(base + p, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) })
      const text = await res.text()
      let parsed
      try { parsed = text ? JSON.parse(text) : null } catch { parsed = text }
      return { status: res.status, body: parsed, headers: res.headers }
    }
  }
}

test('two users over the real handler and real rows: uploads, every export and every document read or write act for the token owner only', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  const tokens = createMachineTokenStore(pool)
  await createAuthStore(pool).addUser('andrea')
  const T2 = newMachineToken()
  const T1 = newMachineToken()
  await tokens.add({ userId: 2, tokenHash: hashMachineToken(T2), label: 'andrea' })
  await tokens.add({ userId: 1, tokenHash: hashMachineToken(T1), label: 'owner second' })
  const s = await liveStack(pool)
  try {
    const hdr = { 'automation-name': 'shared-name', 'session-id': 's' }
    // the same automation name for both users; the env token, a user 1 token and user 2's token
    assert.equal((await s.call('POST', '/ingest/health-auto-export', ENV, { who: 'env' }, hdr)).status, 202)
    assert.equal((await s.call('POST', '/ingest/health-auto-export', T1, { who: 'owner-token' }, hdr)).status, 202)
    assert.equal((await s.call('POST', '/ingest/health-auto-export', T2, { who: 'andrea' }, hdr)).status, 202)
    const rows = (await pool.query('SELECT user_id, payload FROM raw_payload ORDER BY id')).rows.map((r) => [Number(r.user_id), r.payload.who])
    assert.deepEqual(rows, [[1, 'env'], [1, 'owner-token'], [2, 'andrea']])
    const rawOf = async (/** @type {string} */ t) => (await s.call('GET', '/export/raw?automation=shared-name', t)).body.map((/** @type {any} */ r) => r.payload.who)
    assert.deepEqual(await rawOf(ENV), ['env', 'owner-token'])
    assert.deepEqual(await rawOf(T1), ['env', 'owner-token'])
    assert.deepEqual(await rawOf(T2), ['andrea'])

    // strava: the same provider activity id for both users
    const ride = (/** @type {number} */ distance) => ({ id: 555, start_date_local: '2030-01-10T08:00:00Z', start_date: '2030-01-10T08:00:00Z', sport_type: 'Ride', name: 'r', distance, has_heartrate: false })
    await upsertActivities(pool, 1, [ride(1000)])
    await upsertActivities(pool, 2, [ride(2000)])
    const distancesOf = async (/** @type {string} */ t) => (await s.call('GET', '/export/strava', t)).body.map((/** @type {any} */ r) => r.distance)
    assert.deepEqual([await distancesOf(ENV), await distancesOf(T2)], [[1000], [2000]])
    assert.equal((await s.call('GET', '/export/garmin', T2)).status, 200)
    assert.equal((await s.call('GET', '/export/garmin', ENV)).status, 200)
    assert.equal((await s.call('GET', '/export/athlete', T2)).status, 200)

    // documents: the same kind for both users, each writes at revision 0, neither sees or overwrites the other's
    const doc = (/** @type {string} */ owner) => ({ revision: 0, document: { owner } })
    assert.equal((await s.call('PUT', '/documents/profile', ENV, doc('owner'))).status, 200)
    assert.equal((await s.call('PUT', '/documents/profile', T2, doc('andrea'))).status, 200, 'revision 0 is free for user 2 although user 1 already saved one')
    assert.deepEqual([(await s.call('GET', '/documents/profile', ENV)).body.document, (await s.call('GET', '/documents/profile', T2)).body.document], [{ owner: 'owner' }, { owner: 'andrea' }])
    assert.equal((await s.call('PUT', '/documents/profile', T2, { revision: 0, document: { owner: 'x' } })).status, 409)
    assert.equal((await s.call('GET', '/documents/training', T2)).body.document, null)
  } finally { await s.close() }
}))

test('over real rows: another user\'s token is refused on the single-root file route and never reaches the owner\'s providers; revocation is immediate; last-used is written once', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  const tokens = createMachineTokenStore(pool)
  await createAuthStore(pool).addUser('andrea')
  const T2 = newMachineToken()
  const { id } = await tokens.add({ userId: 2, tokenHash: hashMachineToken(T2), label: '' })
  const s = await liveStack(pool)
  try {
    // the single-root file route (this stack has no per-user roots) refuses another user; the owner's providers (the single-user
    // handler shape) are never another user's: they answer "not configured" and run nothing
    const file = await s.call('GET', '/export/file?path=extract/weight.csv', T2)
    assert.deepEqual([file.status, file.body], [403, { error: 'user_scope_unsupported' }])
    for (const [p, error] of [['/sync/strava', 'strava not configured'], ['/sync/garmin', 'garmin not configured']]) {
      const r = await s.call('POST', p, T2)
      assert.deepEqual([r.status, r.body], [409, { error }], p)
    }
    assert.deepEqual(s.events, [], 'no sync ran')
    assert.equal((await s.call('GET', '/export/files', ENV)).status, 200)
    assert.equal((await s.call('POST', '/sync/strava', ENV)).status, 200)
    assert.deepEqual(s.events, ['files:export_files', 'sync.strava'])

    // last-used: set by the first request, not rewritten by the next ones
    const lastUsed = async () => (await pool.query('SELECT last_used_at FROM machine_token WHERE id = $1', [id])).rows[0].last_used_at
    const first = await lastUsed()
    assert.ok(first instanceof Date, 'the refused requests above already authenticated, so last-used was set once')
    await s.call('GET', '/export/athlete', T2)
    await s.call('GET', '/export/strava', T2)
    assert.equal((await lastUsed()).getTime(), first.getTime(), 'not rewritten within the interval')

    // revocation: by the script's store, from "another process" (a second store on the same pool), effective on the next request
    const before = await s.call('GET', '/export/raw?automation=a', 'z'.repeat(48))
    assert.equal(await createMachineTokenStore(pool).revoke(id, new Date()), 'revoked')
    const after = await s.call('GET', '/export/raw?automation=a', T2)
    assert.deepEqual([after.status, after.body], [before.status, before.body])
    assert.deepEqual([after.status, after.body], [401, { error: 'unauthorized' }])
  } finally { await s.close() }
}))

test('the script over real rows: token add / list / revoke, a token that then works over HTTP and stops when revoked, and no list line shows a secret', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  await createAuthStore(pool).addUser('andrea')
  const sink = () => { const c = /** @type {string[]} */ ([]); return Object.assign(new Writable({ write (x, _e, cb) { c.push(String(x)); cb() } }), { text: () => c.join('') }) }
  const user = async (/** @type {string[]} */ argv) => { const stdout = sink(); const stderr = sink(); const code = await run(argv, { pool, stdin: Readable.from([]), stdout, stderr }); return { code, out: stdout.text(), err: stderr.text() } }
  const added = await user(['token', 'add', 'andrea', 'iphone'])
  assert.equal(added.code, 0)
  const token = added.out.trim()
  assert.match(token, /^hct_[A-Za-z0-9_-]{43}$/)
  const row = (await pool.query('SELECT user_id, label, token_hash FROM machine_token')).rows[0]
  assert.deepEqual([Number(row.user_id), row.label, Buffer.compare(row.token_hash, hashMachineToken(token))], [2, 'iphone', 0])
  const s = await liveStack(pool)
  try {
    assert.equal((await s.call('GET', '/export/athlete', token)).status, 200)
    const listed = await user(['token', 'list', 'andrea'])
    assert.equal(listed.code, 0)
    assert.match(listed.out, /^id\tlabel\tcreated\tlast used\trevoked\n1\tiphone\t\d{4}-\d\d-\d\dT[\d:]{8}Z\t\d{4}-\d\d-\d\dT[\d:]{8}Z\t-\n$/)
    assert.ok(![listed.out, listed.err, added.err].some((t) => t.includes(token) || t.includes(hashMachineToken(token).toString('hex'))))
    assert.equal((await user(['token', 'revoke', '1'])).code, 0)
    assert.equal((await s.call('GET', '/export/athlete', token)).status, 401)
    assert.match((await user(['token', 'list', 'andrea'])).out, /\t\d{4}-\d\d-\d\dT[\d:]{8}Z\n$/)
    assert.equal((await user(['token', 'revoke', '42'])).code, 1)
  } finally { await s.close() }
}))
