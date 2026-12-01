/**
 * T7 / S5, on two real Postgres databases with the real migrations: another install's data (its user 1) moves into a
 * NEW user of this one (scripts/import-install.js). The source is filled through the real stores wherever one exists,
 * so the fixture cannot drift from the schema. Skips without TEST_DATABASE_URL (pg-helper.js); every test makes its own
 * source and target databases and drops them.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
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
import { run } from '../../scripts/import-install.js'
import { IMPORT_TABLES, openSourcePool, importInstall } from '../../src/import-install.js'

const quiet = () => {}
/** @typedef {import('../../src/db.js').Pool} Pool */
/** @typedef {import('../../src/food-validate.js').ProductInput} ProductInput @typedef {import('../../src/food-validate.js').RecipeInput} RecipeInput */

const COPIED = IMPORT_TABLES.filter((t) => t.mode !== 'skip').map((t) => t.table)
const PROVIDERS = IMPORT_TABLES.filter((t) => t.mode === 'providers').map((t) => t.table)

/** Two migrated, empty databases: the other install's (source) and this install's (target). @param {import('node:test').TestContext} t */
async function installs (t) {
  const sourceDb = await freshDatabase()
  const targetDb = await freshDatabase()
  const source = createPool(sourceDb.url, { log: quiet })
  const target = createPool(targetDb.url, { log: quiet })
  t.after(async () => {
    await source.end()
    await target.end()
    await sourceDb.drop()
    await targetDb.drop()
  })
  await migrate(source, quiet)
  await migrate(target, quiet)
  return { sourceDb, targetDb, source, target }
}

/** @param {import('node:test').TestContext} t */
function scratch (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-import-pg-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const ride = (/** @type {number} */ id, /** @type {string} */ start) => ({ id, start_date_local: start, start_date: start, sport_type: 'Ride', name: `Ride ${id}`, has_heartrate: true, device_name: 'Edge', gear_id: 'b1' })
const garmin = (/** @type {number} */ id, /** @type {string} */ gmt) => ({
  activityId: id, activityName: 'Synthetic', startTimeLocal: gmt.replace('08:', '09:'), startTimeGMT: gmt,
  activityType: { typeKey: 'indoor_cycling' }, duration: 3600, movingDuration: 3500, avgPower: 118, normPower: 125, averageHR: 140, maxHR: 170
})
/** @type {(name: string, barcode: string | null) => ProductInput} */
const product = (name, barcode) => /** @type {ProductInput} */ ({ name, brand: null, store: 'mercadona', barcode, unit: 'g', per100: { kcal: 60, protein: 10, carbs: 4, fat: 0.2 }, servingSize: 125, source: 'label' })
const basicRice = { basic: 'rice', name: 'Rice', unit: 'g', amount: 80, per100: { kcal: 350, protein: 7, carbs: 77, fat: 1 } }
const rec = (/** @type {number} */ n) => ({ source: 'health-auto-export', automation: 'shortcut', aggregation: null, period: null, sessionId: `s${n}`, byteSize: 5, payload: { n } })

/**
 * A synthetic single-user install: every per-user table of IMPORT_TABLES gets rows for user 1 (the test below checks it).
 * Product ids and recipe ids overlap on purpose (both start at 1), so a log entry that takes a recipe's id for a product's
 * would be seen. @param {Pool} pool @param {{ dangling?: boolean }} [o]
 */
async function fillSource (pool, { dangling = false } = {}) {
  const U = 1
  for (const n of [1, 2, 3]) await insertRawPayload(pool, U, rec(n))
  assert.equal(await upsertActivities(pool, U, [ride(101, '2030-01-10T08:00:00Z'), ride(102, '2030-01-11T08:00:00Z')]), 2)
  await saveHr(pool, U, '101', { status: 'ok', hist: { 120: 60 }, seconds: 60 })
  await pool.query("UPDATE strava_sync_state SET last_synced_at = '2030-01-11T00:00:00Z', last_start_local = '2030-01-11 08:00:00' WHERE user_id = $1", [U])
  await createTokenStore(pool, U).save('refresh-token-of-the-source')
  await saveAthlete(pool, U, { athlete: { id: 1 }, gear: { bikes: [{ id: 'b1' }], shoes: [] }, gearScopeMissing: false })
  await saveSyncStatus(pool, U, { stravaOkAt: null, stravaError: null, stravaErrorAt: null, tokenSaveFailed: false, triggerAt: null, triggerSeq: 7, triggerError: null, triggerErrorSeq: null })

  const food = createFoodStore(pool)
  const yogur = /** @type {any} */ (await food.insertProduct(U, product('Yogur', '8480000123456')))
  const pan = /** @type {any} */ (await food.insertProduct(U, product('Pan', null)))
  await food.archiveProduct(U, pan.id)
  const bowl = /** @type {any} */ (await food.insertRecipe(U, /** @type {RecipeInput} */ (/** @type {unknown} */ ({
    name: 'Bowl', kind: 'serving', servings: 2, ingredients: [{ productId: yogur.id, amount: 100 }, { productId: pan.id, amount: 50 }, basicRice]
  }))))
  await food.insertRecipe(U, /** @type {RecipeInput} */ (/** @type {unknown} */ ({
    name: 'Batch', kind: 'batch', cookedWeightG: 500, ingredients: dangling ? [{ productId: 999999, amount: 1 }] : [{ productId: yogur.id, amount: 200 }]
  })))
  const log = (/** @type {string} */ label, /** @type {string} */ refType, /** @type {number | null} */ refId, /** @type {string | null} */ requestId) => food.insertLog(U, { date: '2030-01-10', meal: 'breakfast', refType: /** @type {any} */ (refType), refId, label, amount: 1, unit: 'serving', kcal: 100, protein: null, carbs: null, fat: null, requestId })
  await log('Yogur', 'product', yogur.id, 'req-00000001')
  await log('Bowl', 'recipe', bowl.id, 'req-00000002')
  await log('Pan', 'product', pan.id, null)
  await log('Quick', 'quick', null, null)

  await pool.query("INSERT INTO app_settings (user_id, goal, target_weight_kg, locale) VALUES ($1, 'cut', 70.5, 'es')", [U])
  await pool.query('INSERT INTO app_profile (user_id, data) VALUES ($1, $2)', [U, JSON.stringify({ sex: 'x', heightCm: 170 })])
  await createDocumentStore(pool).put(U, 'plan', { zeta: 1, alpha: [3, 2, 1] }, 0)
  const journal = createJournalStore(pool)
  await journal.putDay(U, { date: '2030-01-10', answers: { alcohol: 2 }, notes: 'synthetic' })
  await journal.putDay(U, { date: '2030-01-11', answers: {}, notes: null })
  await journal.setDisabled(U, ['nap'])
  assert.equal(await upsertGarminActivities(pool, U, [garmin(1, '2030-03-01 08:00:00'), garmin(2, '2030-03-02 08:00:00')]), 2)
  await saveGarminWorkout(pool, U, '1', [{ i: 1, intensity: 'ACTIVE', dur_type: 'TIME', dur: 60, target: 'POWER_3S', low: 1, high: 2, value: null }])
  await saveGarminHistoryComplete(pool, U)
  const credentials = createProviderCredentialStore(pool)
  await credentials.setStrava(U, { clientId: '111', clientSecret: 'strava-secret-of-the-source' })
  await credentials.setGarmin(U, { apiKey: 'garmin-key-of-the-source', expires: '2031-01-01' })

  // what must never travel: the password, the sessions, the machine tokens
  await pool.query("UPDATE app_user SET password_hash = 'scrypt$source-hash' WHERE id = $1", [U])
  await pool.query("INSERT INTO app_session (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES ($1, $2, now(), now(), now() + interval '1 day')", [Buffer.alloc(32, 7), U])
  await createMachineTokenStore(pool).add({ userId: U, tokenHash: Buffer.alloc(32, 9), label: 'phone' })
  await createPasswordLinkStore(pool).replace({ userId: U, tokenHash: Buffer.alloc(32, 19), now: new Date('2030-01-01T00:00:00Z'), expiresAt: new Date('2030-01-03T00:00:00Z') })
}

/** This install: the owner (user 1) with data, `andrea` (the new user, id 2, a password hash already set), `third` (id 3) with data. @param {Pool} pool */
async function fillTarget (pool) {
  await pool.query("INSERT INTO app_user (username, password_hash) VALUES ('andrea', 'scrypt$andrea-hash'), ('third', 'scrypt$third-hash')")
  const ids = (await pool.query('SELECT id, username FROM app_user ORDER BY id')).rows.map((r) => [Number(r.id), r.username])
  assert.deepEqual(ids, [[1, 'owner'], [2, 'andrea'], [3, 'third']])
  const food = createFoodStore(pool)
  for (const u of [1, 3]) {
    for (const n of [1, 2, 3]) await insertRawPayload(pool, u, rec(90 + u * 10 + n))
    for (const n of ['A', 'B', 'C']) await food.insertProduct(u, product(`Own ${u}${n}`, null))
    await food.insertRecipe(u, /** @type {RecipeInput} */ (/** @type {unknown} */ ({ name: `Own recipe ${u}`, kind: 'serving', servings: 1, ingredients: [] })))
    await createDocumentStore(pool).put(u, 'plan', { owner: u }, 0)
    await createJournalStore(pool).putDay(u, { date: '2030-05-01', answers: { alcohol: 0 }, notes: `own ${u}` })
    await createProviderCredentialStore(pool).setGarmin(u, { apiKey: `key-${u}` })
  }
}

/** Every row of the listed tables that does NOT belong to `exceptUser`, the users and the ledger: a byte-for-byte picture.
 * @param {Pool} pool @param {number | null} exceptUser */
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

/** The schema: columns, indexes, constraints (the tool must never change it). @param {Pool} pool */
async function schemaOf (pool) {
  const cols = await pool.query("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2")
  const idx = await pool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1")
  const cons = await pool.query("SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2")
  return JSON.stringify([cols.rows, idx.rows, cons.rows])
}

/** A user's rows of one table, without `user_id`, sorted (identical content = identical result). @param {Pool} pool @param {string} table @param {number} userId */
async function userRows (pool, table, userId) {
  return (await pool.query(`SELECT j FROM (SELECT (to_jsonb(t) - 'user_id')::text AS j FROM ${table} t WHERE user_id = $1) s ORDER BY j`, [userId])).rows.map((r) => r.j)
}
/** @param {Pool} pool @param {string} table @param {number} userId */
async function count (pool, table, userId) {
  return Number((await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [userId])).rows[0].n)
}

function sink () {
  /** @type {string[]} */
  const chunks = []
  const stream = new Writable({ write (chunk, _enc, cb) { chunks.push(String(chunk)); cb() } })
  return Object.assign(stream, { text: () => chunks.join('') })
}

/**
 * @param {{ sourceDb: { url: string }, target: Pool }} i @param {string[]} argv
 * @param {{ roots?: { dataDir: string, filesDir?: string | null, siteDir: string }, sourceUrl?: string }} [o]
 */
async function runImport (i, argv, { roots, sourceUrl } = {}) {
  const stdout = sink()
  const stderr = sink()
  const code = await run(argv, { env: { SOURCE_DATABASE_URL: sourceUrl ?? i.sourceDb.url }, pool: i.target, stdout, stderr, ...(roots ? { roots } : {}) })
  return { code, out: stdout.text(), err: stderr.text() }
}

/** The names of a user's food products, by id. @param {Pool} pool @param {number} userId */
async function productNames (pool, userId) {
  return new Map((await pool.query('SELECT id::text AS id, name FROM food_product WHERE user_id = $1', [userId])).rows.map((r) => [r.id, r.name]))
}

test('the fixture gives every imported table at least one row, so a table the import forgets cannot hide', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  for (const table of IMPORT_TABLES.map((x) => x.table)) assert.ok(await count(i.source, table, 1) > 0, `the fixture has no row for ${table}`)
})

test('the guard: every table with a user_id column is in the import list (a new migration cannot be left out silently), and the list names only real tables', { skip }, async (t) => {
  const i = await installs(t)
  const real = (await i.target.query("SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'user_id' ORDER BY 1")).rows.map((r) => r.table_name)
  const listed = IMPORT_TABLES.map((x) => x.table)
  assert.deepEqual(real.filter((n) => !listed.includes(n)), [], 'a table with user_id that scripts/import-install.js (IMPORT_TABLES) does not mention')
  assert.deepEqual(listed.filter((n) => !real.includes(n)), [], 'a listed table without user_id')
})

test('the import: another install\'s user 1 becomes a new user, ids remapped, nothing else touched, nothing secret copied', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const targetOthers = await snapshot(i.target, 2)
  const sourceAll = await snapshot(i.source, null)
  const schemaBefore = await schemaOf(i.target)
  const seqBefore = (await i.target.query('SELECT last_value::text FROM food_product_id_seq')).rows[0].last_value

  const r = await runImport(i, ['--as', 'andrea'])
  assert.equal(r.code, 0, r.err)

  // natural-key tables: the same rows under the new user id
  for (const table of IMPORT_TABLES.filter((x) => x.mode === 'natural').map((x) => x.table)) {
    assert.deepEqual(await userRows(i.target, table, 2), await userRows(i.source, table, 1), table)
  }
  assert.equal((await i.target.query("SELECT data::text AS d FROM app_document WHERE user_id = 2 AND kind = 'plan'")).rows[0].d, '{"zeta":1,"alpha":[3,2,1]}', 'a JSON document keeps its key order and text')
  // raw payloads: new ids, the same order and content
  const raw = (/** @type {Pool} */ p, /** @type {number} */ u) => p.query('SELECT session_id, payload::text AS payload, received_at::text AS at, id::text AS id FROM raw_payload WHERE user_id = $1 ORDER BY id', [u]).then((x) => x.rows)
  const [rawSrc, rawDst] = [await raw(i.source, 1), await raw(i.target, 2)]
  assert.deepEqual(rawDst.map(({ id, ...rest }) => rest), rawSrc.map(({ id, ...rest }) => rest))
  assert.ok(rawDst.every((x) => !rawSrc.some((y) => y.id === x.id)), 'raw payload ids were remapped too')
  // products: new ids (the other users advanced the sequence), same content; the archived one stays archived
  const srcProducts = (await i.source.query('SELECT id::text AS id, name, archived, barcode FROM food_product WHERE user_id = 1 ORDER BY name')).rows
  const dstProducts = (await i.target.query('SELECT id::text AS id, name, archived, barcode FROM food_product WHERE user_id = 2 ORDER BY name')).rows
  assert.deepEqual(dstProducts.map(({ id, ...rest }) => rest), srcProducts.map(({ id, ...rest }) => rest))
  assert.ok(dstProducts.every((p) => !srcProducts.some((s) => s.id === p.id)), 'product ids were remapped, not kept')
  const dstNames = await productNames(i.target, 2)
  const srcNames = await productNames(i.source, 1)
  // recipes: every product ingredient points at the TARGET user's product of the same name; basic snapshots untouched
  const ingredients = async (/** @type {Pool} */ p, /** @type {number} */ u) => Object.fromEntries((await p.query('SELECT name, ingredients FROM food_recipe WHERE user_id = $1', [u])).rows.map((r) => [r.name, r.ingredients]))
  const [recSrc, recDst] = [await ingredients(i.source, 1), await ingredients(i.target, 2)]
  assert.deepEqual(Object.keys(recDst).sort(), ['Batch', 'Bowl'])
  for (const name of Object.keys(recSrc)) {
    assert.equal(recDst[name].length, recSrc[name].length)
    recSrc[name].forEach((/** @type {any} */ ing, /** @type {number} */ n) => {
      const got = recDst[name][n]
      if (ing.productId == null) return assert.deepEqual(got, ing, 'a basic snapshot is copied as it is')
      assert.equal(dstNames.get(String(got.productId)), srcNames.get(String(ing.productId)), `${name} ingredient ${n} follows its product`)
      assert.equal(got.amount, ing.amount)
    })
  }
  // log: product entries point at the user's own product, the recipe entry at the user's own recipe (ids overlap on purpose)
  const logs = (await i.target.query('SELECT label, ref_type, ref_id::text AS ref_id, request_id FROM food_log WHERE user_id = 2 ORDER BY id')).rows
  assert.deepEqual(logs.map((l) => [l.label, l.ref_type, l.request_id]), [['Yogur', 'product', 'req-00000001'], ['Bowl', 'recipe', 'req-00000002'], ['Pan', 'product', null], ['Quick', 'quick', null]])
  assert.equal(dstNames.get(logs[0].ref_id), 'Yogur')
  assert.equal(dstNames.get(logs[2].ref_id), 'Pan')
  assert.equal(logs[3].ref_id, null)
  const bowl = (await i.target.query("SELECT id::text AS id FROM food_recipe WHERE user_id = 2 AND name = 'Bowl'")).rows[0].id
  assert.equal(logs[1].ref_id, bowl)

  // never imported without --with-providers, and never at all: run state, sessions, machine tokens, the password
  for (const table of ['sync_status', 'app_session', 'machine_token', 'password_link', ...PROVIDERS]) assert.equal(await count(i.target, table, 2), 0, `${table} of the new user stays empty`)
  assert.equal((await i.target.query("SELECT password_hash FROM app_user WHERE username = 'andrea'")).rows[0].password_hash, 'scrypt$andrea-hash', 'their password is untouched')
  assert.equal(await count(i.target, 'strava_sync_state', 2), 1)
  // S3: every other user's rows, user 1 of this install included, are byte-identical; S4: schema and ledger unchanged
  assert.deepEqual(await snapshot(i.target, 2), targetOthers)
  assert.equal(await schemaOf(i.target), schemaBefore)
  // the source is only read
  assert.deepEqual(await snapshot(i.source, null), sourceAll)
  // output: a count per table, a summary, no secret
  for (const table of IMPORT_TABLES.map((x) => x.table)) assert.ok(r.out.includes(table), `${table} is in the report`)
  assert.match(r.out, /imported \d+ rows in \d+ tables into andrea \(id 2\)/)
  const everything = r.out + r.err
  for (const secret of ['strava-secret-of-the-source', 'garmin-key-of-the-source', 'refresh-token-of-the-source', 'scrypt$source-hash', createHash('sha256').update('x').digest('hex')]) assert.ok(!everything.includes(secret), secret)
  // sequences: the new user's and the others' next ids do not collide with what was imported
  const food = createFoodStore(i.target)
  const next = /** @type {any} */ (await food.insertProduct(2, product('After import', null)))
  const nextOther = /** @type {any} */ (await food.insertProduct(3, product('After import too', null)))
  const all = (await i.target.query('SELECT id::text AS id FROM food_product')).rows.map((x) => x.id)
  assert.equal(new Set(all).size, all.length)
  assert.ok(BigInt(next.id) > BigInt(seqBefore) && BigInt(nextOther.id) > BigInt(next.id))
})

test('--with-providers also moves the provider credentials and the Strava refresh token (and only then)', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const r = await runImport(i, ['--as', 'andrea', '--with-providers'])
  assert.equal(r.code, 0, r.err)
  for (const table of PROVIDERS) assert.deepEqual(await userRows(i.target, table, 2), await userRows(i.source, table, 1), table)
  assert.equal(await count(i.target, 'provider_credential', 2), 2)
  assert.equal(await createTokenStore(i.target, 2).load(), 'refresh-token-of-the-source')
  const everything = r.out + r.err
  for (const secret of ['strava-secret-of-the-source', 'garmin-key-of-the-source', 'refresh-token-of-the-source']) assert.ok(!everything.includes(secret), 'secrets are moved, never printed')
  // the other users' credentials are untouched
  assert.equal((await createProviderCredentialStore(i.target).get(3, 'garmin'))?.provider, 'garmin')
})

test('--dry-run prints the counts and writes nothing (rows, sequences, files)', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const root = scratch(t)
  const dataDir = path.join(root, 'data')
  const src = path.join(root, 'src')
  fs.mkdirSync(path.join(src, 'extract'), { recursive: true })
  fs.writeFileSync(path.join(src, 'extract', 'weight.csv'), 'date,value\n')

  const before = await snapshot(i.target, null)
  const seq = async () => (await i.target.query('SELECT last_value::text, is_called FROM food_product_id_seq')).rows[0]
  const seqBefore = await seq()
  const r = await runImport(i, ['--as', 'andrea', '--source-data', src, '--dry-run', '--with-providers'], { roots: { dataDir, filesDir: null, siteDir: path.join(root, 'site') } })
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /dry run/i)
  for (const [table, n] of [['raw_payload', 3], ['food_product', 2], ['food_recipe', 2], ['food_log', 4], ['strava_activity', 2], ['garmin_activity', 2], ['provider_credential', 2]]) {
    assert.match(r.out, new RegExp(`${table}\\s.*\\b${n}\\b`), `${table} has ${n} rows in the report`)
  }
  assert.deepEqual(await snapshot(i.target, null), before, 'no row written')
  assert.deepEqual(await seq(), seqBefore, 'no sequence value taken')
  assert.equal(fs.existsSync(dataDir), false, 'no folder created')
  assert.match(r.out, /1 file/)
})

test('refuses, with nothing written: ledgers that differ, a source with another user, a target user with data, an unknown user, the same database', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const before = await snapshot(i.target, null)
  const check = async (/** @type {string} */ label, /** @type {string[]} */ argv, /** @type {RegExp} */ message, /** @type {{ sourceUrl?: string }} */ o = {}) => {
    const r = await runImport(i, argv, o)
    assert.equal(r.code, 1, `${label}: ${r.out}${r.err}`)
    assert.match(r.err, message, label)
    assert.deepEqual(await snapshot(i.target, null), before, `${label}: the target is unchanged`)
  }

  await check('unknown user', ['--as', 'ghost'], /no user ghost.*user\.js add/s)
  await check('the target itself as the source', ['--as', 'andrea'], /same database/i, { sourceUrl: i.targetDb.url })

  // a ledger that differs: a changed hash, then a missing migration
  await i.source.query("UPDATE schema_migrations SET checksum = 'deadbeef' WHERE name = '020_journal_tenancy.sql'")
  await check('hash differs', ['--as', 'andrea'], /020_journal_tenancy\.sql/)
  const real = (await i.target.query("SELECT checksum FROM schema_migrations WHERE name = '020_journal_tenancy.sql'")).rows[0].checksum
  await i.source.query("UPDATE schema_migrations SET checksum = $1 WHERE name = '020_journal_tenancy.sql'", [real])
  await i.source.query("DELETE FROM schema_migrations WHERE name = '025_provider_credential.sql'")
  await check('migration missing on one side', ['--as', 'andrea'], /025_provider_credential\.sql/)
  await i.source.query('DROP TABLE schema_migrations')
  await check('no ledger at all', ['--as', 'andrea'], /ledger|schema_migrations/i)
})

test('refuses a source that has data of another user, and a target user that already has data (naming the first table)', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const before = await snapshot(i.target, null)

  // the target user has rows: the first table of the list that has some is named
  await createFoodStore(i.target).insertProduct(2, product('Already here', null))
  await createJournalStore(i.target).putDay(2, { date: '2030-02-02', answers: {}, notes: null })
  const target2 = await snapshot(i.target, null)
  let r = await runImport(i, ['--as', 'andrea'])
  assert.equal(r.code, 1)
  assert.match(r.err, /andrea.*food_product/s)
  assert.ok(!r.err.includes('journal_day'), 'only the FIRST table is named')
  assert.deepEqual(await snapshot(i.target, null), target2)
  await i.target.query('DELETE FROM food_product WHERE user_id = 2')
  await i.target.query('DELETE FROM journal_day WHERE user_id = 2')
  assert.deepEqual(await snapshot(i.target, null), before)

  // provider tables only count when the providers are asked for
  await createProviderCredentialStore(i.target).setGarmin(2, { apiKey: 'andrea-own-key' })
  r = await runImport(i, ['--as', 'andrea', '--with-providers'])
  assert.equal(r.code, 1)
  assert.match(r.err, /provider_credential/)
  r = await runImport(i, ['--as', 'andrea'])
  assert.equal(r.code, 0, r.err)
  assert.equal((await createProviderCredentialStore(i.target).get(2, 'garmin'))?.provider, 'garmin', 'their own key stays')

  // a source with data of another user (a second user's food product) is refused: it is not a single-user install
  const j = await installs(t)
  await fillSource(j.source)
  await fillTarget(j.target)
  await j.source.query("INSERT INTO app_user (username) VALUES ('extra')")
  await createFoodStore(j.source).insertProduct(2, product('Not yours', null))
  const beforeJ = await snapshot(j.target, null)
  r = await runImport(j, ['--as', 'andrea'])
  assert.equal(r.code, 1)
  assert.match(r.err, /food_product/)
  assert.match(r.err, /another user|other user|single-user/i)
  assert.deepEqual(await snapshot(j.target, null), beforeJ)
  // even only a second user row, with no data, is refused
  await j.source.query('DELETE FROM food_product WHERE user_id = 2')
  r = await runImport(j, ['--as', 'andrea'])
  assert.equal(r.code, 1)
  assert.match(r.err, /app_user|another user|other user/i)
})

test('a recipe that names a product the source does not have is refused, naming the table and the id, and nothing is written', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source, { dangling: true })
  await fillTarget(i.target)
  const before = await snapshot(i.target, null)
  const r = await runImport(i, ['--as', 'andrea'])
  assert.equal(r.code, 1)
  assert.match(r.err, /food_recipe/)
  assert.match(r.err, /999999/)
  assert.deepEqual(await snapshot(i.target, null), before)
})

test('one transaction: a failure in the LAST table rolls every earlier table back, the files are not placed, the staging is gone', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const root = scratch(t)
  const dataDir = path.join(root, 'data')
  const src = path.join(root, 'src')
  fs.mkdirSync(path.join(src, 'extract'), { recursive: true })
  fs.writeFileSync(path.join(src, 'extract', 'weight.csv'), 'date,value\n')
  // the last table of the list that is always copied: its insert fails in the target, as a broken disk or a rule would
  const last = COPIED.filter((x) => !PROVIDERS.includes(x)).at(-1)
  assert.equal(last, 'garmin_sync_state')
  await i.target.query("CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$")
  await i.target.query(`CREATE TRIGGER boom BEFORE INSERT ON ${last} FOR EACH ROW EXECUTE FUNCTION boom()`)
  const before = await snapshot(i.target, null)
  const r = await runImport(i, ['--as', 'andrea', '--source-data', src], { roots: { dataDir, filesDir: null, siteDir: path.join(root, 'site') } })
  assert.equal(r.code, 1)
  assert.match(r.err, /injected failure/)
  assert.deepEqual(await snapshot(i.target, null), before, 'every table is as it was')
  for (const table of COPIED) assert.equal(await count(i.target, table, 2), 0, table)
  assert.equal(fs.existsSync(path.join(dataDir, 'users', '2')), false)
  const leftovers = fs.existsSync(path.join(dataDir, 'users')) ? fs.readdirSync(path.join(dataDir, 'users')) : []
  assert.deepEqual(leftovers, [], 'no staging folder is left behind')
})

test('files: the source data root lands under the new user\'s roots only; the owner\'s files and another user\'s are byte-identical; symlinks and the reserved folder are listed as skipped', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const root = scratch(t)
  const dataDir = path.join(root, 'data')
  const siteDir = path.join(root, 'site')
  // the target's existing files: the owner's (the roots themselves) and user 3's
  fs.mkdirSync(path.join(dataDir, 'extract'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'extract', 'weight.csv'), 'owner data')
  fs.mkdirSync(path.join(dataDir, 'files', 'documents'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'files', 'documents', 'owner.txt'), 'owner doc')
  fs.mkdirSync(path.join(dataDir, 'users', '3', 'extract'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'users', '3', 'extract', 'weight.csv'), 'third data')
  fs.mkdirSync(path.join(siteDir, 'users', '3'), { recursive: true })
  fs.writeFileSync(path.join(siteDir, 'users', '3', 'index.html'), '<p>third</p>')
  const tree = (/** @type {string} */ dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort().map((f) => `${path.relative(root, f)}:${createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`)
  const beforeData = tree(root)

  const src = path.join(root, 'src')
  fs.mkdirSync(path.join(src, 'extract'), { recursive: true })
  fs.mkdirSync(path.join(src, 'profile'), { recursive: true })
  fs.mkdirSync(path.join(src, 'files', 'manuals'), { recursive: true })
  fs.writeFileSync(path.join(src, 'extract', 'weight.csv'), 'andrea data')
  fs.writeFileSync(path.join(src, 'profile', 'settings.json'), '{}')
  fs.writeFileSync(path.join(src, 'files', 'manuals', 'bike.pdf'), 'manual')
  fs.writeFileSync(path.join(src, 'server.json'), '{"token":"keep-out"}')
  fs.symlinkSync(path.join(dataDir, 'extract', 'weight.csv'), path.join(src, 'extract', 'owner-link'))
  fs.mkdirSync(path.join(src, 'users', '5'), { recursive: true })
  fs.writeFileSync(path.join(src, 'users', '5', 'x.csv'), 'x')

  const r = await runImport(i, ['--as', 'andrea', '--source-data', src], { roots: { dataDir, filesDir: null, siteDir } })
  assert.equal(r.code, 0, r.err)
  assert.equal(fs.readFileSync(path.join(dataDir, 'users', '2', 'extract', 'weight.csv'), 'utf8'), 'andrea data')
  assert.equal(fs.readFileSync(path.join(dataDir, 'users', '2', 'profile', 'settings.json'), 'utf8'), '{}')
  assert.equal(fs.readFileSync(path.join(dataDir, 'files', 'users', '2', 'manuals', 'bike.pdf'), 'utf8'), 'manual')
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'users', '2')).sort(), ['extract', 'profile'], 'files/ went to the files folder, server.json and users/ stayed out')
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'users', '2', 'extract')), ['weight.csv'], 'the symlink was not copied')
  // nothing outside the new user's folders changed: everything that existed before is identical
  const after = new Set(tree(root))
  for (const entry of beforeData) assert.ok(after.has(entry), `${entry} is untouched`)
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'users')).sort(), ['2', '3'], 'no staging folder is left')
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'files', 'users')).sort(), ['2'])
  assert.equal(fs.existsSync(path.join(siteDir, 'users', '2')), false, 'the page is built on their first sign-in, not copied')
  // reported: counts, and what was skipped with the reason
  assert.match(r.out, /3 files/)
  assert.match(r.out, /skipped/i)
  for (const name of ['server.json', 'users', 'owner-link']) assert.ok(r.out.includes(name), `${name} is listed as skipped`)
  assert.ok(!(r.out + r.err).includes('keep-out'))
})

test('files: an existing non-empty folder of the new user is never overwritten, and then nothing is written to the database either', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const root = scratch(t)
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(dataDir, 'users', '2', 'extract'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'users', '2', 'extract', 'old.csv'), 'already theirs')
  const src = path.join(root, 'src')
  fs.mkdirSync(path.join(src, 'extract'), { recursive: true })
  fs.writeFileSync(path.join(src, 'extract', 'new.csv'), 'new')
  const before = await snapshot(i.target, null)
  const r = await runImport(i, ['--as', 'andrea', '--source-data', src], { roots: { dataDir, filesDir: null, siteDir: path.join(root, 'site') } })
  assert.equal(r.code, 1)
  assert.match(r.err, /overwrite|not empty/i)
  assert.deepEqual(await snapshot(i.target, null), before)
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'users', '2', 'extract')), ['old.csv'])
})

test('files: the source folder may be neither this install\'s own data folder (it would copy the owner\'s data) nor a parent of the destination', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const root = scratch(t)
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(dataDir, 'extract'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'extract', 'weight.csv'), 'owner data')
  const before = await snapshot(i.target, null)
  for (const sourceData of [dataDir, root]) {
    const r = await runImport(i, ['--as', 'andrea', '--source-data', sourceData], { roots: { dataDir, filesDir: null, siteDir: path.join(root, 'site') } })
    assert.equal(r.code, 1, sourceData)
    assert.match(r.err, /OTHER install/)
  }
  assert.deepEqual(await snapshot(i.target, null), before)
  assert.equal(fs.existsSync(path.join(dataDir, 'users')), false)
})

test('files: a folder that cannot be written (a read-only mount) is a refusal that names it, and nothing is written', { skip: skip || (process.getuid?.() === 0 && 'root can write anywhere') }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const root = scratch(t)
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir)
  fs.chmodSync(dataDir, 0o555)
  t.after(() => { try { fs.chmodSync(dataDir, 0o755) } catch { /* already removed */ } })
  const src = path.join(root, 'src')
  fs.mkdirSync(path.join(src, 'extract'), { recursive: true })
  fs.writeFileSync(path.join(src, 'extract', 'weight.csv'), 'x')
  const before = await snapshot(i.target, null)
  const r = await runImport(i, ['--as', 'andrea', '--source-data', src], { roots: { dataDir, filesDir: null, siteDir: path.join(root, 'site') } })
  assert.equal(r.code, 1)
  assert.match(r.err, /cannot write to .*data/)
  assert.deepEqual(await snapshot(i.target, null), before)
})

test('the source is opened read-only: any write through it is refused by Postgres', { skip }, async (t) => {
  const i = await installs(t)
  const pool = openSourcePool(i.sourceDb.url)
  t.after(() => pool.end())
  await assert.rejects(pool.query("INSERT INTO app_user (username) VALUES ('nope')"), (/** @type {any} */ err) => err.code === '25006')
  await assert.rejects(pool.query('CREATE TABLE nope (a int)'), (/** @type {any} */ err) => err.code === '25006')
  assert.equal(Number((await pool.query('SELECT count(*)::int AS n FROM app_user')).rows[0].n), 1)
})

test('files: --dry-run refuses a folder the real run could not write, and an EMPTY files/ folder in the source is no reason to refuse either run', { skip: skip || (process.getuid?.() === 0 && 'root can write anywhere') }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const root = scratch(t)
  const dataDir = path.join(root, 'data')
  const filesDir = path.join(root, 'files')
  fs.mkdirSync(dataDir)
  fs.mkdirSync(filesDir)
  fs.chmodSync(filesDir, 0o555)
  t.after(() => { try { fs.chmodSync(filesDir, 0o755) } catch { /* already removed */ } })
  const roots = { dataDir, filesDir, siteDir: path.join(root, 'site') }
  const src = path.join(root, 'src')
  fs.mkdirSync(path.join(src, 'extract'), { recursive: true })
  fs.writeFileSync(path.join(src, 'extract', 'weight.csv'), 'x')
  fs.mkdirSync(path.join(src, 'files', 'documents'), { recursive: true })
  fs.writeFileSync(path.join(src, 'files', 'documents', 'a.pdf'), 'pdf')
  const before = await snapshot(i.target, null)
  // the files folder is read-only and the source has files for it: the dry run says so, as the real run would
  const dry = await runImport(i, ['--as', 'andrea', '--source-data', src, '--dry-run'], { roots })
  assert.equal(dry.code, 1)
  assert.match(dry.err, /cannot write to .*files/)
  assert.deepEqual(await snapshot(i.target, null), before)
  assert.deepEqual(fs.readdirSync(dataDir), [])
  // an empty files/ folder (a wholesale copy of the other install's data root carries one) places nothing there: both runs pass
  fs.rmSync(path.join(src, 'files', 'documents'), { recursive: true })
  assert.equal((await runImport(i, ['--as', 'andrea', '--source-data', src, '--dry-run'], { roots })).code, 0)
  const real = await runImport(i, ['--as', 'andrea', '--source-data', src], { roots })
  assert.equal(real.code, 0, real.err)
  assert.deepEqual(fs.readdirSync(filesDir), [])
  assert.equal(fs.readFileSync(path.join(dataDir, 'users', '2', 'extract', 'weight.csv'), 'utf8'), 'x')
})

test('files: the source folder may not be another user\'s folder of THIS install (it would copy another person\'s files)', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const root = scratch(t)
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(dataDir, 'users', '3', 'extract'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'users', '3', 'extract', 'weight.csv'), 'user 3 data')
  const before = await snapshot(i.target, null)
  for (const sourceData of [path.join(dataDir, 'users', '3'), path.join(dataDir, 'users'), path.join(dataDir, 'users', '3', 'extract')]) {
    const r = await runImport(i, ['--as', 'andrea', '--source-data', sourceData], { roots: { dataDir, filesDir: null, siteDir: path.join(root, 'site') } })
    assert.equal(r.code, 1, sourceData)
    assert.match(r.err, /another user of this install/, sourceData)
  }
  assert.deepEqual(await snapshot(i.target, null), before)
  assert.equal(fs.existsSync(path.join(dataDir, 'users', '2')), false)
})

test('files: a source anywhere INSIDE this install\'s data root or files root is refused (its extract/, its files/documents), telling where to stage the other install\'s data', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const root = scratch(t)
  const dataDir = path.join(root, 'data')
  const filesDir = path.join(root, 'files')
  for (const sub of [path.join(dataDir, 'extract'), path.join(dataDir, 'staged'), path.join(filesDir, 'documents')]) fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'extract', 'weight.csv'), 'owner data')
  const before = await snapshot(i.target, null)
  const roots = { dataDir, filesDir, siteDir: path.join(root, 'site') }
  for (const sourceData of [path.join(dataDir, 'extract'), path.join(dataDir, 'staged'), path.join(filesDir, 'documents')]) {
    for (const flags of [[], ['--dry-run']]) {
      const r = await runImport(i, ['--as', 'andrea', '--source-data', sourceData, ...flags], { roots })
      assert.equal(r.code, 1, sourceData)
      assert.match(r.err, /inside this install's/, sourceData)
      assert.match(r.err, /outside them/, sourceData)
    }
  }
  assert.deepEqual(await snapshot(i.target, null), before)
  assert.equal(fs.existsSync(path.join(dataDir, 'users')), false)
  // the one exception: the staging folder of the data root (the only writable place in the container)
  const staging = path.join(dataDir, 'import-staging')
  fs.mkdirSync(path.join(staging, 'extract'), { recursive: true })
  fs.writeFileSync(path.join(staging, 'extract', 'weight.csv'), 'other install')
  const ok = await runImport(i, ['--as', 'andrea', '--source-data', staging], { roots })
  assert.equal(ok.code, 0, ok.err)
  assert.equal(fs.readFileSync(path.join(dataDir, 'users', '2', 'extract', 'weight.csv'), 'utf8'), 'other install')
  assert.equal(fs.readFileSync(path.join(dataDir, 'extract', 'weight.csv'), 'utf8'), 'owner data')
})

test('files: an unreadable SOURCE file or folder is a source problem naming its path and the fix (a dry run too), never "cannot write to"', { skip: skip || (process.getuid?.() === 0 && 'root can read anywhere') }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  await fillTarget(i.target)
  const root = scratch(t)
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir)
  const roots = { dataDir, filesDir: null, siteDir: path.join(root, 'site') }
  const before = await snapshot(i.target, null)
  for (const kind of ['file', 'folder']) {
    const src = path.join(root, `src-${kind}`)
    fs.mkdirSync(path.join(src, 'extract', 'locked'), { recursive: true })
    fs.writeFileSync(path.join(src, 'extract', 'ok.csv'), 'x')
    fs.writeFileSync(path.join(src, 'extract', 'locked', 'secret.csv'), 'y')
    const bad = kind === 'file' ? path.join(src, 'extract', 'locked', 'secret.csv') : path.join(src, 'extract', 'locked')
    fs.chmodSync(bad, 0o000)
    try {
    for (const flags of [['--dry-run'], []]) {
      const r = await runImport(i, ['--as', 'andrea', '--source-data', src, ...flags], { roots })
      assert.equal(r.code, 1, `${kind} ${flags}`)
      assert.ok(r.err.includes(bad), `${kind}: names the unreadable path\n${r.err}`)
      assert.match(r.err, /readable/)
      assert.doesNotMatch(r.err, /cannot write to/)
      assert.match(r.err, /nothing was written/)
    }
    assert.deepEqual(await snapshot(i.target, null), before)
    assert.deepEqual(fs.readdirSync(dataDir), [], 'no staging folder is left behind')
    } finally { fs.chmodSync(bad, 0o755) }
  }
})

/** This install's pool, counting the raw_payload INSERTs a transaction sends. @param {Pool} pool @param {{ inserts: number }} c @returns {Pool} */
function countingTarget (pool, c) {
  return /** @type {any} */ ({
    query: (/** @type {string} */ sql, /** @type {any} */ v) => pool.query(sql, v),
    connect: async () => {
      const client = await pool.connect()
      return { query: (/** @type {string} */ sql, /** @type {any} */ v) => { if (/^INSERT INTO raw_payload/.test(sql)) c.inserts++; return client.query(sql, v) }, release: () => client.release() }
    }
  })
}

test('copy batches are bounded by bytes as well as rows: big rows go in several INSERTs (a row over the budget alone), the result is identical, small rows keep one INSERT', { skip }, async (t) => {
  const i = await installs(t)
  await fillSource(i.source)
  for (const n of [11, 12, 13, 14]) await insertRawPayload(i.source, 1, { ...rec(n), payload: { n, blob: 'x'.repeat(6000) } })
  await fillTarget(i.target)
  const small = { inserts: 0 }
  await importInstall({ source: i.source, target: countingTarget(i.target, small), username: 'andrea' })
  assert.equal(small.inserts, 1, 'the default budget: 7 rows are one INSERT, as before')
  const rawRows = (/** @type {number} */ u) => i.target.query('SELECT session_id, payload::text AS payload FROM raw_payload WHERE user_id = $1 ORDER BY id', [u]).then((x) => x.rows)
  const whole = await rawRows(2)

  const j = await installs(t)
  await fillSource(j.source)
  for (const n of [11, 12, 13, 14]) await insertRawPayload(j.source, 1, { ...rec(n), payload: { n, blob: 'x'.repeat(6000) } })
  await fillTarget(j.target)
  const big = { inserts: 0 }
  await importInstall({ source: j.source, target: countingTarget(j.target, big), username: 'andrea', batchBytes: 5000 })
  assert.equal(big.inserts, 5, 'the three small rows together, each row over the budget alone')
  assert.deepEqual((await j.target.query('SELECT session_id, payload::text AS payload FROM raw_payload WHERE user_id = 2 ORDER BY id')).rows, whole, 'the same rows in the same order')
})
