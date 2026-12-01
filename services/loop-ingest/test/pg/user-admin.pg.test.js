/**
 * T9 / L50 on a real Postgres with the real migrations: `user.js rename` and `user.js delete` (src/user-delete.js). Users are
 * filled through the real stores wherever one exists, so the fixture cannot drift from the schema, and EVERY table of
 * IMPORT_TABLES gets rows for each of users 1 to 3 (asserted). Skips without TEST_DATABASE_URL (pg-helper.js); every test
 * makes its own database and its own scratch folders and removes them.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate, insertRawPayload } from '../../src/db.js'
import { upsertActivities, createTokenStore } from '../../src/strava-db.js'
import { saveHr } from '../../src/hr-db.js'
import { saveAthlete } from '../../src/athlete-db.js'
import { saveSyncStatus } from '../../src/sync-status-db.js'
import { upsertGarminActivities, saveGarminWorkout, saveGarminHistoryComplete } from '../../src/garmin-db.js'
import { createFoodStore } from '../../src/food-db.js'
import { createJournalStore } from '../../src/journal-db.js'
import { createDocumentStore } from '../../src/documents-db.js'
import { createProviderCredentialStore } from '../../src/provider-credentials-db.js'
import { createMachineTokenStore } from '../../src/machine-token-db.js'
import { createPasswordLinkStore } from '../../src/password-link-db.js'
import { createAuthStore } from '../../src/auth-db.js'
import { createUserEraser } from '../../src/user-delete.js'
import { IMPORT_TABLES } from '../../src/import-install.js'
import { run } from '../../scripts/user.js'
import { userExistsIn } from '../../src/user-builds.js'

const quiet = () => {}
/** @typedef {import('../../src/db.js').Pool} Pool */
/** @typedef {import('../../src/food-validate.js').ProductInput} ProductInput @typedef {import('../../src/food-validate.js').RecipeInput} RecipeInput */

/** @param {import('node:test').TestContext} t */
async function database (t) {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  t.after(async () => { await pool.end(); await db.drop() })
  await migrate(pool, quiet)
  return pool
}

/** @param {import('node:test').TestContext} t */
function scratch (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-user-admin-pg-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const ride = (/** @type {number} */ id, /** @type {string} */ start) => ({ id, start_date_local: start, start_date: start, sport_type: 'Ride', name: `Ride ${id}`, has_heartrate: true, device_name: 'Edge', gear_id: 'b1' })
const garmin = (/** @type {number} */ id, /** @type {string} */ gmt) => ({
  activityId: id, activityName: 'Synthetic', startTimeLocal: gmt.replace('08:', '09:'), startTimeGMT: gmt,
  activityType: { typeKey: 'indoor_cycling' }, duration: 3600, movingDuration: 3500, avgPower: 118, normPower: 125, averageHR: 140, maxHR: 170
})
/** @type {(name: string) => ProductInput} */
const product = (name) => /** @type {ProductInput} */ ({ name, brand: null, store: 'mercadona', barcode: null, unit: 'g', per100: { kcal: 60, protein: 10, carbs: 4, fat: 0.2 }, servingSize: 125, source: 'label' })

/** Rows in EVERY table of IMPORT_TABLES for one user, through the real stores. @param {Pool} pool @param {number} U */
async function fillUser (pool, U) {
  for (const n of [1, 2, 3]) await insertRawPayload(pool, U, { source: 'health-auto-export', automation: 'shortcut', aggregation: null, period: null, sessionId: `s${U}-${n}`, byteSize: 5, payload: { n } })
  await upsertActivities(pool, U, [ride(U * 100 + 1, '2030-01-10T08:00:00Z'), ride(U * 100 + 2, '2030-01-11T08:00:00Z')])
  await saveHr(pool, U, String(U * 100 + 1), { status: 'ok', hist: { 120: 60 }, seconds: 60 })
  await createTokenStore(pool, U).save(`refresh-token-${U}`)
  await saveAthlete(pool, U, { athlete: { id: U }, gear: { bikes: [{ id: 'b1' }], shoes: [] }, gearScopeMissing: false })
  await saveSyncStatus(pool, U, { stravaOkAt: null, stravaError: null, stravaErrorAt: null, tokenSaveFailed: false, triggerAt: null, triggerSeq: 7 + U, triggerError: null, triggerErrorSeq: null })
  const food = createFoodStore(pool)
  const yogur = /** @type {any} */ (await food.insertProduct(U, product(`Yogur ${U}`)))
  const bowl = /** @type {any} */ (await food.insertRecipe(U, /** @type {RecipeInput} */ (/** @type {unknown} */ ({ name: `Bowl ${U}`, kind: 'serving', servings: 2, ingredients: [{ productId: yogur.id, amount: 100 }] }))))
  await food.insertLog(U, { date: '2030-01-10', meal: 'breakfast', refType: 'product', refId: yogur.id, label: 'Yogur', amount: 1, unit: 'serving', kcal: 100, protein: null, carbs: null, fat: null, requestId: `req-0000000${U}` })
  await food.insertLog(U, { date: '2030-01-10', meal: 'lunch', refType: 'recipe', refId: bowl.id, label: 'Bowl', amount: 1, unit: 'serving', kcal: 300, protein: null, carbs: null, fat: null, requestId: null })
  await pool.query('INSERT INTO app_settings (user_id, goal, target_weight_kg, locale) VALUES ($1, \'cut\', 70.5, \'es\')', [U])
  await pool.query('INSERT INTO app_profile (user_id, data) VALUES ($1, $2)', [U, JSON.stringify({ sex: 'x', heightCm: 170 })])
  await createDocumentStore(pool).put(U, 'plan', { zeta: U }, 0)
  const journal = createJournalStore(pool)
  await journal.putDay(U, { date: '2030-01-10', answers: { alcohol: 2 }, notes: 'synthetic' })
  await journal.setDisabled(U, ['nap'])
  await upsertGarminActivities(pool, U, [garmin(U * 100 + 1, '2030-03-01 08:00:00')])
  await saveGarminWorkout(pool, U, String(U * 100 + 1), [{ i: 1, intensity: 'ACTIVE', dur_type: 'TIME', dur: 60, target: 'POWER_3S', low: 1, high: 2, value: null }])
  await saveGarminHistoryComplete(pool, U)
  const credentials = createProviderCredentialStore(pool)
  await credentials.setStrava(U, { clientId: `11${U}`, clientSecret: `strava-secret-${U}` })
  await credentials.setGarmin(U, { apiKey: `garmin-key-${U}`, expires: '2031-01-01' })
  await pool.query('UPDATE app_user SET password_hash = $2 WHERE id = $1', [U, `scrypt$hash-${U}`])
  await pool.query("INSERT INTO app_session (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES ($1, $2, now(), now(), now() + interval '1 day')", [Buffer.alloc(32, U), U])
  await createMachineTokenStore(pool).add({ userId: U, tokenHash: Buffer.alloc(32, 90 + U), label: 'phone' })
  await createPasswordLinkStore(pool).replace({ userId: U, tokenHash: Buffer.alloc(32, 120 + U), now: new Date('2030-01-01T00:00:00Z'), expiresAt: new Date('2030-01-03T00:00:00Z') })
}

/** The owner, `maria` (2) and `pablo` (3), each with data in every table. @param {Pool} pool */
async function fillInstall (pool) {
  await pool.query("INSERT INTO app_user (username) VALUES ('maria'), ('pablo')")
  assert.deepEqual((await pool.query('SELECT id, username FROM app_user ORDER BY id')).rows.map((r) => [Number(r.id), r.username]), [[1, 'owner'], [2, 'maria'], [3, 'pablo']])
  for (const U of [1, 2, 3]) await fillUser(pool, U)
  for (const { table } of IMPORT_TABLES) for (const U of [1, 2, 3]) assert.ok((await pool.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [U])).rows.length > 0, `the fixture has no row of user ${U} in ${table}`)
}

/** Every row of every listed table (the users, the ledger too) that does NOT belong to `exceptUser`, as text, sorted. @param {Pool} pool @param {number | null} exceptUser */
async function snapshot (pool, exceptUser) {
  /** @type {Record<string, string[]>} */
  const out = {}
  for (const { table } of IMPORT_TABLES) {
    const where = exceptUser == null ? '' : `WHERE user_id <> ${Number(exceptUser)}`
    out[table] = (await pool.query(`SELECT j FROM (SELECT row_to_json(t)::text AS j FROM ${table} t ${where}) s ORDER BY j`)).rows.map((r) => r.j)
  }
  const where = exceptUser == null ? '' : `WHERE id <> ${Number(exceptUser)}`
  out.app_user = (await pool.query(`SELECT j FROM (SELECT row_to_json(u)::text AS j FROM app_user u ${where}) s ORDER BY j`)).rows.map((r) => r.j)
  out.schema_migrations = (await pool.query('SELECT row_to_json(m)::text AS j FROM schema_migrations m ORDER BY name')).rows.map((r) => r.j)
  return out
}

/** @param {string} base */
function installFolders (base) {
  const roots = { dataDir: path.join(base, 'data'), filesDir: path.join(base, 'files'), siteDir: path.join(base, 'site') }
  for (const [kind, root] of Object.entries(roots)) {
    for (const id of [null, 2, 3]) {
      const dir = id === null ? root : path.join(root, 'users', String(id))
      fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'sub', 'f.txt'), `${kind} ${id}`)
    }
  }
  return roots
}

/** @param {string} dir @returns {Record<string, string>} */
function tree (dir) {
  /** @type {Record<string, string>} */
  const out = {}
  /** @param {string} d */
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name)
      if (fs.statSync(full).isDirectory()) walk(full)
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8')
    }
  }
  walk(dir)
  return out
}

function sink () {
  /** @type {string[]} */
  const chunks = []
  const stream = new Writable({ write (chunk, _enc, cb) { chunks.push(String(chunk)); cb() } })
  return Object.assign(stream, { text: () => chunks.join('') })
}

/** @param {Pool} pool @param {string[]} argv @param {object} [io] */
async function user (pool, argv, io = {}) {
  const stdout = sink(); const stderr = sink()
  const code = await run(argv, { pool, stdin: Readable.from([]), stdout, stderr, ...io })
  return { code, out: stdout.text(), err: stderr.text() }
}

test('rename on real rows: only app_user.username changes; a session made before still resolves, now under the new name; tokens and data stay', { skip }, async (t) => {
  const pool = await database(t)
  await fillInstall(pool)
  const store = createAuthStore(pool)
  const hash = Buffer.alloc(32, 2)
  assert.equal((await store.findSession(hash, new Date()))?.username, 'maria')
  const rows = async () => ({ ...(await snapshot(pool, null)), app_user: [] })
  const before = await rows()
  const userBefore = (await pool.query('SELECT id, password_hash, created_at FROM app_user WHERE id = 2')).rows[0]
  const done = await user(pool, ['rename', 'maria', 'Mar.ia'])
  assert.deepEqual([done.code, done.err, done.out], [0, '', 'renamed maria to mar.ia (id 2)\n'])
  const session = await store.findSession(hash, new Date())
  assert.deepEqual([session?.userId, session?.username], [2, 'mar.ia'])
  assert.deepEqual(await rows(), before, 'no per-user table changed (sessions, tokens, credentials, data)')
  assert.deepEqual((await pool.query('SELECT id, password_hash, created_at FROM app_user WHERE id = 2')).rows[0], userBefore)
  assert.deepEqual((await pool.query('SELECT id, username FROM app_user ORDER BY id')).rows.map((r) => [Number(r.id), r.username]), [[1, 'owner'], [2, 'mar.ia'], [3, 'pablo']])
})

test('rename refusals on real rows: a taken name (the unique index decides) and an unknown user exit 1, an invalid name exits 2; nothing changes', { skip }, async (t) => {
  const pool = await database(t)
  await fillInstall(pool)
  const before = await snapshot(pool, null)
  assert.deepEqual((await user(pool, ['rename', 'maria', 'pablo'])).code, 1)
  assert.equal((await user(pool, ['rename', 'ghost', 'x'])).code, 1)
  assert.equal((await user(pool, ['rename', 'maria', 'no spaces'])).code, 2)
  // the store itself, two names racing for one name: the second is `taken`, never an exception
  const store = createAuthStore(pool)
  assert.equal(await store.renameUser(2, 'pablo'), 'taken')
  assert.equal(await store.renameUser(99, 'free'), 'missing')
  assert.deepEqual(await snapshot(pool, null), before)
})

test('delete: every row of the user in every table goes, then the user and the folders; every other user\'s rows and folders (user 1 included) are byte-identical', { skip }, async (t) => {
  const pool = await database(t)
  await fillInstall(pool)
  const base = scratch(t)
  const roots = installFolders(base)
  const rowsBefore = await snapshot(pool, 2)
  const foldersBefore = tree(base)
  const done = await user(pool, ['delete', 'maria', '--confirm', 'maria'], { roots })
  assert.deepEqual([done.code, done.err], [0, ''])
  assert.match(done.out, /deleted user maria \(id 2\): \d+ rows in 22 tables/)
  for (const { table } of IMPORT_TABLES) assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = 2`)).rows[0].n, 0, table)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM app_user WHERE id = 2')).rows[0].n, 0)
  assert.deepEqual(await snapshot(pool, null), { ...rowsBefore, app_user: rowsBefore.app_user }, 'every row of every other user and the ledger')
  const after = tree(base)
  const gone = Object.keys(foldersBefore).filter((k) => !(k in after))
  assert.equal(gone.length, 3)
  assert.ok(gone.every((k) => /(^|\/)users\/2\//.test(k)))
  for (const k of Object.keys(after)) assert.equal(after[k], foldersBefore[k], k)
  // the name is free again, and a new user does not inherit an id of the deleted one's data
  assert.equal((await user(pool, ['add', 'maria'])).code, 0)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM food_log WHERE user_id = (SELECT id FROM app_user WHERE username = $1)', ['maria'])).rows[0].n, 0)
})

test('delete: the rows removed per table are the rows the dry run listed, and a dry run changes nothing', { skip }, async (t) => {
  const pool = await database(t)
  await fillInstall(pool)
  const base = scratch(t)
  const roots = installFolders(base)
  const rows = await snapshot(pool, null)
  const folders = tree(base)
  const dry = await user(pool, ['delete', 'maria', '--dry-run'], { roots })
  assert.deepEqual([dry.code, dry.err], [0, ''])
  const counts = new Map(dry.out.split('\n').map((l) => l.split('\t')).filter((p) => p.length === 2).map(([k, v]) => [k, Number(v)]))
  for (const { table } of IMPORT_TABLES) assert.equal(counts.get(table), (await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = 2`)).rows[0].n, table)
  for (const root of Object.values(roots)) assert.ok(dry.out.includes(path.join(root, 'users', '2')))
  assert.deepEqual(await snapshot(pool, null), rows)
  assert.deepEqual(tree(base), folders)
  const erased = await createUserEraser(pool).erase(2)
  assert.deepEqual(erased?.map((r) => [r.table, r.rows]), IMPORT_TABLES.map(({ table }) => [table, counts.get(table)]))
})

for (const failing of ['app_user', 'journal_day', 'strava_activity']) {
  test(`delete: a failure at the ${failing} delete rolls the whole database part back and no folder is touched`, { skip }, async (t) => {
    const pool = await database(t)
    await fillInstall(pool)
    const base = scratch(t)
    const roots = installFolders(base)
    const rows = await snapshot(pool, null)
    const folders = tree(base)
    // a pool whose connections fail on the one late DELETE (the earlier ones really ran inside the transaction)
    const flaky = {
      query: pool.query.bind(pool),
      /** @returns {Promise<any>} */
      async connect () {
        const client = await pool.connect()
        return {
          query (/** @type {string} */ sql, /** @type {unknown[]} */ params) {
            if (new RegExp(`^DELETE FROM "?${failing}"?\\b`).test(sql)) return Promise.reject(new Error(`injected failure in ${failing}`))
            return client.query(sql, params)
          },
          release: (/** @type {Error | undefined} */ err) => client.release(err)
        }
      }
    }
    const r = await user(pool, ['delete', 'maria', '--confirm', 'maria'], { roots, eraser: createUserEraser(/** @type {any} */ (flaky)) })
    assert.equal(r.code, 1)
    assert.match(r.err, /failed: injected failure/)
    assert.deepEqual(await snapshot(pool, null), rows, 'every table, user 2 included, as before')
    assert.deepEqual(tree(base), folders)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = \'idle in transaction\' AND datname = current_database()')).rows[0].n, 0, 'no connection left in the transaction')
  })
}

test('delete: a table with a user_id column that IMPORT_TABLES does not list stops the delete before anything is removed', { skip }, async (t) => {
  const pool = await database(t)
  await fillInstall(pool)
  await pool.query('CREATE TABLE future_thing (user_id BIGINT NOT NULL, note TEXT)')
  await pool.query("INSERT INTO future_thing VALUES (2, 'x')")
  const rows = await snapshot(pool, null)
  const r = await user(pool, ['delete', 'maria', '--confirm', 'maria'])
  assert.equal(r.code, 1)
  assert.match(r.err, /future_thing.*not in IMPORT_TABLES/)
  assert.deepEqual(await snapshot(pool, null), rows)
})

test('delete: the owner (user 1, under any name) and an unknown user are refused with nothing changed; the eraser refuses user 1 on its own', { skip }, async (t) => {
  const pool = await database(t)
  await fillInstall(pool)
  const base = scratch(t)
  const roots = installFolders(base)
  const rows = await snapshot(pool, null)
  const folders = tree(base)
  assert.equal((await user(pool, ['delete', 'owner', '--confirm', 'owner'], { roots })).code, 1)
  assert.equal((await user(pool, ['delete', 'ghost', '--confirm', 'ghost'], { roots })).code, 1)
  assert.equal((await user(pool, ['delete', 'maria'], { roots })).code, 2)
  assert.equal((await user(pool, ['delete', 'maria', '--confirm', 'pablo'], { roots })).code, 2)
  await assert.rejects(() => createUserEraser(pool).erase(1), /never deleted/)
  assert.equal(await createUserEraser(pool).erase(99), null)
  assert.deepEqual(await snapshot(pool, null), rows)
  assert.deepEqual(tree(base), folders)
})

test('userExistsIn (what the builder asks before and after a build): true for a user, false once user.js delete removed them, false for an id nobody has', { skip }, async (t) => {
  const pool = await database(t)
  await fillInstall(pool)
  const exists = userExistsIn(pool)
  assert.deepEqual([await exists(1), await exists(2), await exists(999)], [true, true, false])
  assert.notEqual(await createUserEraser(pool).erase(2), null)
  assert.deepEqual([await exists(1), await exists(2)], [true, false])
})
