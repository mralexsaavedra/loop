/**
 * The real migrations (sql/) on a real Postgres: an empty database, a pre-ledger install with data, a
 * second boot, an edited migration and two processes booting at once. Skips without TEST_DATABASE_URL.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate } from '../../src/db.js'
import { CORE_MIGRATIONS, OPTIONAL_MIGRATIONS, checksum, runMigrations } from '../../src/migrations.js'
import pg from 'pg'
import { createFoodStore } from '../../src/food-db.js'
import { createJournalStore } from '../../src/journal-db.js'
import { createDocumentStore } from '../../src/documents-db.js'
import { createTokenStore } from '../../src/strava.js'
import { listStravaActivities } from '../../src/export.js'
import { loadSyncStatus } from '../../src/sync-status-db.js'
import { loadAthlete, listDevices } from '../../src/athlete.js'
import { listGarminActivities, loadGarminState } from '../../src/garmin-db.js'

const ALL = [...CORE_MIGRATIONS, ...Object.values(OPTIONAL_MIGRATIONS).flat()]
const readSql = (/** @type {string} */ f) => readFile(new URL(`../../sql/${f}`, import.meta.url), 'utf8')
const quiet = () => {}

/** @typedef {import('../../src/db.js').Pool} Pool @typedef {Awaited<ReturnType<typeof freshDatabase>>} FreshDb */
/** @param {(pool: Pool, db: FreshDb) => Promise<void>} fn */
async function withDb (fn) {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  try { await fn(pool, db) } finally { await pool.end(); await db.drop() }
}
/** @param {import('../../src/db.js').Queryable} pool */
async function ledger (pool) {
  const { rows } = await pool.query('SELECT name, checksum, applied_at FROM schema_migrations ORDER BY name')
  return rows
}

test('an empty database: every migration runs once, every group is available, the ledger holds each file with its checksum', { skip }, () => withDb(async (pool) => {
  /** @type {{ file?: string }[]} */
  const events = []
  const available = await migrate(pool, (l) => events.push(JSON.parse(l)))
  assert.deepEqual(available, { food: true, settings: true, profile: true, journal: true, documents: true, garmin: true })
  assert.deepEqual(events.map((e) => e.file).sort(), [...ALL].sort())
  const rows = await ledger(pool)
  assert.deepEqual(rows.map((/** @type {{ name: string }} */ r) => r.name), [...ALL].sort())
  for (const r of rows) assert.equal(r.checksum, checksum(await readSql(r.name)), r.name)
  for (const t of ['raw_payload', 'strava_activity', 'sync_status', 'strava_athlete', 'food_product', 'food_log', 'app_settings', 'strava_activity_hr', 'journal_day', 'app_profile']) {
    const { rows: [{ ok }] } = await pool.query('SELECT to_regclass($1) IS NOT NULL AS ok', [t])
    assert.equal(ok, true, t)
  }
}))

test('a second boot runs nothing: 009 no longer re-creates its CHECK on every start', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  const oid = async () => (await pool.query("SELECT oid FROM pg_constraint WHERE conname = 'strava_activity_hr_status_check'")).rows[0].oid
  const before = await oid()
  /** @type {string[]} */
  const events = []
  assert.deepEqual(await migrate(pool, (l) => events.push(l)), { food: true, settings: true, profile: true, journal: true, documents: true, garmin: true })
  assert.deepEqual(events, [], 'nothing applied')
  assert.equal(await oid(), before, 'the constraint was not dropped and re-added')
}))

// the files that existed before multi-user (001-015): an install from before the tenancy files has exactly these applied
const isTenancyFile = (/** @type {string} */ f) => /^(01[6-9]|02\d)_/.test(f)
const LEGACY = ALL.filter((f) => !isTenancyFile(f))

test('an install from before the ledger (001-015 applied, none recorded, data in the tables): first boot keeps every row, fills the ledger and applies the tenancy files', { skip }, () => withDb(async (pool) => {
  // what the pre-ledger service did on every boot: run each file, record nothing
  for (const f of LEGACY) await pool.query(await readSql(f))
  await pool.query("INSERT INTO raw_payload (source, byte_size, payload) VALUES ('health-auto-export', 2, '{}')")
  await pool.query("INSERT INTO strava_activity (id, start_local, sport_type, payload) VALUES (42, '2026-10-01T08:00:00', 'Ride', '{\"has_heartrate\": true}')")
  await pool.query("INSERT INTO strava_activity_hr (activity_id, status, attempts) VALUES (42, 'retry', 2)")
  await pool.query("INSERT INTO food_product (name, store, unit, kcal_100, protein_100, carbs_100, fat_100, source) VALUES ('Oats', 'other', 'g', 370, 13, 60, 7, 'manual')")
  await pool.query("INSERT INTO food_log (date, meal, ref_type, label, amount, unit, kcal) VALUES ('2026-10-01', 'breakfast', 'quick', 'Coffee', 1, 'serving', 5)")
  await pool.query("INSERT INTO app_settings (id, goal, target_weight_kg) VALUES (1, 'cut', 70)")
  await pool.query("INSERT INTO journal_day (date, answers) VALUES ('2026-10-01', '{\"alcohol\": 0}')")
  await pool.query('INSERT INTO app_profile (id, data) VALUES (1, \'{"sex": "m"}\')')
  await pool.query('UPDATE sync_status SET trigger_seq = 17 WHERE id = 1')
  const counts = async () => (await pool.query(`SELECT
      (SELECT count(*) FROM raw_payload)::int AS raw, (SELECT count(*) FROM strava_activity)::int AS strava,
      (SELECT count(*) FROM strava_activity_hr WHERE status = 'retry' AND attempts = 2)::int AS hr,
      (SELECT count(*) FROM food_product)::int AS products, (SELECT count(*) FROM food_log)::int AS log,
      (SELECT goal FROM app_settings) AS goal, (SELECT count(*) FROM journal_day)::int AS journal,
      (SELECT data->>'sex' FROM app_profile) AS sex, (SELECT trigger_seq FROM sync_status)::int AS seq`)).rows[0]
  const before = await counts()
  assert.deepEqual(before, { raw: 1, strava: 1, hr: 1, products: 1, log: 1, goal: 'cut', journal: 1, sex: 'm', seq: 17 })

  assert.deepEqual(await migrate(pool, quiet), { food: true, settings: true, profile: true, journal: true, documents: true, garmin: true })
  assert.deepEqual(await counts(), before, 'every row survives')
  assert.deepEqual((await ledger(pool)).map((/** @type {{ name: string }} */ r) => r.name), [...ALL].sort(), 'the ledger is filled, tenancy files included')
}))

// the 18 per-person tables of 001-015 (every table the tenancy files give an owner)
const PERSON_TABLES = [
  'raw_payload', 'strava_activity', 'strava_activity_hr', 'strava_sync_state', 'sync_status', 'strava_token', 'strava_athlete',
  'food_product', 'food_recipe', 'food_log', 'app_settings', 'app_profile', 'journal_day', 'journal_settings', 'app_document',
  'garmin_activity', 'garmin_activity_workout', 'garmin_sync_state'
]

test('S4 upgrade: a database at 001-015 with a row in every per-person table keeps every row, all owned by user 1, and the stores read them as user 1', { skip }, () => withDb(async (pool) => {
  const readLegacy = readSql
  // the ledgered state of a service that ran 001-015 (the previous release)
  await runMigrations(pool, {
    core: CORE_MIGRATIONS.filter((f) => !isTenancyFile(f)),
    optional: Object.fromEntries(Object.entries(OPTIONAL_MIGRATIONS).map(([g, files]) => [g, files.filter((f) => !isTenancyFile(f))])),
    readSql: readLegacy, log: quiet
  })
  assert.equal((await pool.query("SELECT to_regclass('app_user') IS NOT NULL AS has")).rows[0].has, false, 'no user table yet')
  const q = (/** @type {string} */ sql, /** @type {unknown[]} */ values = []) => pool.query(sql, values)
  await q("INSERT INTO raw_payload (source, automation, byte_size, payload) VALUES ('health-auto-export', 'shortcut', 2, '{\"a\":1}')")
  await q("INSERT INTO strava_activity (id, start_local, sport_type, name, payload) VALUES (42, '2026-10-01T08:00:00', 'Ride', 'Morning', '{\"device_name\": \"Edge\", \"gear_id\": \"b1\"}')")
  await q("INSERT INTO strava_activity_hr (activity_id, status, attempts, hr_hist) VALUES (42, 'ok', 0, '{\"140\": 60}')")
  await q("UPDATE strava_sync_state SET last_synced_at = '2026-10-01T09:00:00Z' WHERE id = 1")
  await q('UPDATE sync_status SET trigger_seq = 17, last_strava_error = \'strava_network\' WHERE id = 1')
  await q("INSERT INTO strava_token (id, refresh_token) VALUES (1, 'rt-old')")
  await q('INSERT INTO strava_athlete (id, fetched_at, athlete) VALUES (1, now(), \'{"id": 9}\')')
  await q("INSERT INTO food_product (name, store, barcode, unit, kcal_100, protein_100, carbs_100, fat_100, source) VALUES ('Oats', 'other', '8480000123456', 'g', 370, 13, 60, 7, 'manual')")
  await q("INSERT INTO food_recipe (name, kind, servings, ingredients) VALUES ('Bowl', 'serving', 2, '[]')")
  await q("INSERT INTO food_log (date, meal, ref_type, label, amount, unit, kcal, request_id) VALUES ('2026-10-01', 'breakfast', 'quick', 'Coffee', 1, 'serving', 5, 'req-00000001')")
  await q("INSERT INTO app_settings (id, goal, target_weight_kg, locale) VALUES (1, 'cut', 70, 'es')")
  await q('INSERT INTO app_profile (id, data) VALUES (1, \'{"weightKg": 60}\')')
  await q("INSERT INTO journal_day (date, answers, notes) VALUES ('2026-10-01', '{\"alcohol\": 0}', 'ok')")
  await q("INSERT INTO journal_settings (id, disabled) VALUES (1, '{nap}')")
  await q('INSERT INTO app_document (kind, data, revision) VALUES (\'plan\', \'{"data": {}}\', 3)')
  await q("INSERT INTO garmin_activity (id, start_local, start_utc, type, payload) VALUES (7, '2026-10-01T09:00:00', '2026-10-01T08:00:00Z', 'indoor_cycling', '{}')")
  await q("INSERT INTO garmin_activity_workout (activity_id, status, steps) VALUES (7, 'ok', '[{\"i\":1}]')")
  await q('UPDATE garmin_sync_state SET history_complete = true WHERE id = 1')
  const total = async (/** @type {string} */ t) => (await q(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n
  /** @type {Record<string, number>} */
  const before = {}
  for (const t of PERSON_TABLES) { before[t] = await total(t); assert.ok(before[t] >= 1, `${t} has a row before the upgrade`) }

  assert.deepEqual(await migrate(pool, quiet), { food: true, settings: true, profile: true, journal: true, documents: true, garmin: true })

  // nothing lost, everything owned by user 1
  assert.deepEqual((await q('SELECT id, username FROM app_user')).rows, [{ id: '1', username: 'owner' }])
  for (const t of PERSON_TABLES) {
    assert.equal(await total(t), before[t], `${t}: every row survives`)
    assert.equal((await q(`SELECT count(*)::int AS n FROM ${t} WHERE user_id = 1`)).rows[0].n, before[t], `${t}: every row belongs to user 1`)
  }
  // the next user gets id 2 (the identity sequence follows the explicit id 1)
  assert.equal((await q("INSERT INTO app_user (username) VALUES ('second') RETURNING id")).rows[0].id, '2')
  // the data itself, through the stores, as user 1
  assert.deepEqual((await createFoodStore(pool).listProducts(1)).map((p) => [p.name, p.barcode]), [['Oats', '8480000123456']])
  assert.equal(/** @type {any} */ (await createFoodStore(pool).getLogByRequest(1, 'req-00000001')).label, 'Coffee')
  assert.deepEqual(await createFoodStore(pool).getSettings(1).then((s) => [s.goal, s.targetWeightKg, s.locale]), ['cut', 70, 'es'])
  assert.deepEqual(await createJournalStore(pool).getDisabled(1), ['nap'])
  assert.deepEqual(/** @type {any} */ (await createJournalStore(pool).getDay(1, '2026-10-01')).answers, { alcohol: 0 })
  const plan = /** @type {any} */ (await createDocumentStore(pool).get(1, 'plan'))
  assert.equal(plan.revision, 3, 'the revision counter is kept')
  assert.equal(/** @type {any} */ (await createDocumentStore(pool).put(1, 'plan', { data: { n: 1 } }, 3)).revision, 4, 'the compare-and-set still works on the old row')
  assert.equal((await loadSyncStatus(pool, 1))?.trigger_seq, '17')
  assert.equal((await loadAthlete(pool, 1))?.athlete.id, 9)
  assert.equal(await createTokenStore(pool, 1).load(), 'rt-old')
  assert.equal((await loadGarminState(pool, 1)).historyComplete, true)
  assert.deepEqual((await listDevices(pool, 1)).map((d) => d.name), ['Edge'])
  assert.deepEqual((await listGarminActivities(pool, 1, { sinceId: '0', limit: 5 })).map((r) => [r.id, r.plan_status]), [['7', 'ok']])
  assert.deepEqual((await listStravaActivities(pool, 1, { sinceId: '0', limit: 5 })).map((r) => [r.id, r.hr_hist]), [['42', { 140: 60 }]])
  // the composite foreign keys still cascade
  await q('DELETE FROM strava_activity WHERE user_id = 1 AND id = 42')
  assert.equal(await total('strava_activity_hr'), 0, 'the HR row follows its activity')
  await q('DELETE FROM garmin_activity WHERE user_id = 1 AND id = 7')
  assert.equal(await total('garmin_activity_workout'), 0, 'the workout row follows its activity')
}))

test('a second boot after the upgrade runs nothing, and a fresh database ends in the same shape (an insert without a user fails, an unknown user is refused)', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  /** @type {string[]} */
  const events = []
  await migrate(pool, (l) => events.push(l))
  assert.deepEqual(events, [])
  const refused = (/** @type {Promise<unknown>} */ p, /** @type {string} */ code) => assert.rejects(p, (/** @type {Error & { code?: string }} */ e) => e.code === code)
  // no DEFAULT left on any user_id: forgetting the owner is a NOT NULL violation (23502), never user 1 by accident
  for (const t of PERSON_TABLES) {
    const { rows } = await pool.query("SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = $1 AND column_name = 'user_id'", [t])
    assert.deepEqual(rows, [{ column_default: null, is_nullable: 'NO' }], t)
  }
  await refused(pool.query("INSERT INTO raw_payload (source, byte_size, payload) VALUES ('x', 1, '{}')"), '23502')
  await refused(pool.query("INSERT INTO food_product (name, store, unit, kcal_100, protein_100, carbs_100, fat_100, source) VALUES ('x', 'other', 'g', 1, 0, 0, 0, 'manual')"), '23502')
  await refused(pool.query("INSERT INTO journal_day (date, answers) VALUES ('2030-01-01', '{}')"), '23502')
  await refused(pool.query("INSERT INTO app_document (kind, data, revision) VALUES ('plan', '{}', 1)"), '23502')
  await refused(pool.query("INSERT INTO app_settings (goal) VALUES ('cut')"), '23502')
  // an owner that does not exist
  await refused(pool.query("INSERT INTO raw_payload (user_id, source, byte_size, payload) VALUES (99, 'x', 1, '{}')"), '23503')
  await refused(pool.query("INSERT INTO strava_token (user_id, refresh_token) VALUES (99, 'x')"), '23503')
}))

test('an applied migration edited afterwards refuses the start with a clear message', { skip }, () => withDb(async (pool) => {
  await migrate(pool, quiet)
  await pool.query("UPDATE schema_migrations SET checksum = 'edited' WHERE name = '009_strava_hr_retry.sql'")
  await assert.rejects(migrate(pool, quiet), (/** @type {Error & { code?: string }} */ err) => {
    assert.equal(err.code, 'migration_checksum_mismatch')
    assert.match(err.message, /009_strava_hr_retry\.sql was changed after it was applied/)
    assert.match(err.message, /never edit an applied migration; add a new sql\/ file instead/)
    return true
  })
  // this database's locks only: pg_locks is server-wide and other test files migrate their own databases in parallel
  const { rows: [{ locks }] } = await pool.query("SELECT count(*)::int AS locks FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")
  assert.equal(locks, 0, 'the advisory lock was released')
}))

test('two processes booting at once on an empty database: the advisory lock serialises them, each file applied exactly once', { skip }, () => withDb(async (pool, db) => {
  const other = createPool(db.url, { log: quiet })
  try {
    /** @type {string[]} */
    const applied = []
    const log = (/** @type {string} */ l) => { const e = JSON.parse(l); if (e.event === 'migration_applied') applied.push(e.file) }
    const results = await Promise.all([migrate(pool, log), migrate(other, log), migrate(pool, log)])
    for (const r of results) assert.deepEqual(r, { food: true, settings: true, profile: true, journal: true, documents: true, garmin: true })
    assert.deepEqual([...applied].sort(), [...ALL].sort(), 'no file ran twice')
    assert.equal((await ledger(pool)).length, ALL.length)
  } finally { await other.end() }
}))

test('a migration slower than the pool\'s statement_timeout still runs; the pooled client gets the timeout back afterwards', { skip }, () => withDb(async (_pool, db) => {
  // one client, a 200 ms statement_timeout standing in for the pool's 30 s
  const tight = new pg.Pool({ connectionString: db.url, max: 1, statement_timeout: 200 })
  try {
    await assert.rejects(tight.query('SELECT pg_sleep(0.5)'), /statement timeout/, 'the pool timeout is live')
    const r = await runMigrations(tight, { core: ['900_slow.sql'], optional: {}, readSql: async () => 'SELECT pg_sleep(0.5)', log: quiet })
    assert.deepEqual(r, {})
    assert.equal((await tight.query("SELECT count(*)::int AS n FROM schema_migrations WHERE name = '900_slow.sql'")).rows[0].n, 1)
    assert.equal((await tight.query('SHOW statement_timeout')).rows[0].statement_timeout, '200ms', 'restored on the released client')
    await assert.rejects(tight.query('SELECT pg_sleep(0.5)'), /statement timeout/)
  } finally { await tight.end() }
}))
