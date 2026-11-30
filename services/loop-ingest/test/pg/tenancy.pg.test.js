/**
 * S3, isolation, on a real Postgres with the real migrations: two users store the SAME ids, dates, kinds, barcodes,
 * request ids and provider activity ids, and every store reads and changes only the calling user's rows. The upgrade
 * of an existing single-user database (S4) is in migrations.pg.test.js. Skips without TEST_DATABASE_URL (pg-helper.js).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate, insertRawPayload } from '../../src/db.js'
import { lastRawPayloadAt, listRawPayloads } from '../../src/raw-payload-db.js'
import { upsertActivities, lastSyncedStart, renameStoredActivity, createTokenStore, listStravaActivities } from '../../src/strava-db.js'
import { saveHr, saveFailure, pendingHrActivities, usedBudget } from '../../src/hr-db.js'
import { saveAthlete, recordAthleteFailure, loadAthlete, listDevices, activityGearIds } from '../../src/athlete-db.js'
import { saveSyncStatus, loadSyncStatus } from '../../src/sync-status-db.js'
import {
  upsertGarminActivities, newestGarminStartMs, pendingGarminWorkouts, saveGarminWorkout, saveGarminWorkoutFailure,
  listGarminActivities, loadGarminState, saveGarminHistoryComplete, saveGarminStatus
} from '../../src/garmin-db.js'
import { createFoodStore } from '../../src/food-db.js'
import { createJournalStore } from '../../src/journal-db.js'
import { createDocumentStore } from '../../src/documents-db.js'
import { createProfileStore, moveIdentityToDocument } from '../../src/profile-db.js'

/** @typedef {import('../../src/food-validate.js').ProductInput} ProductInput @typedef {import('../../src/food-validate.js').RecipeInput} RecipeInput */
/** @typedef {import('../../src/food-db.js').LogInsert} LogInsert @typedef {import('../../src/sync-status-db.js').SyncStatusState} SyncStatusState */
/** @typedef {import('../../../../lib/profile/onboarding.mjs').OnboardingProfile} OnboardingProfile */

const quiet = () => {}
/** @type {Awaited<ReturnType<typeof freshDatabase>>} */
let db
/** @type {import('../../src/db.js').Pool} */
let pool
const A = 1
const B = 2
test.before(async () => {
  if (skip) return
  db = await freshDatabase()
  pool = createPool(db.url, { log: quiet })
  await migrate(pool, quiet)
  await pool.query("INSERT INTO app_user (username) VALUES ('second')")
  assert.deepEqual((await pool.query('SELECT id FROM app_user ORDER BY id')).rows.map((r) => Number(r.id)), [A, B])
})
test.after(async () => {
  if (skip) return
  await pool.end()
  await db.drop()
})

test('raw payloads: each user lists and counts only their own, with the same automation name', { skip }, async () => {
  const record = (/** @type {number} */ n) => ({ source: 'health-auto-export', automation: 'shortcut', aggregation: null, period: null, sessionId: `s${n}`, byteSize: 5, payload: { n } })
  const a1 = await insertRawPayload(pool, A, record(1))
  const b1 = await insertRawPayload(pool, B, record(2))
  const a2 = await insertRawPayload(pool, A, record(3))
  const pageOf = async (/** @type {number} */ u) => (await listRawPayloads(pool, u, { automation: 'shortcut', sinceId: 0, limit: 10 })).rows.map((r) => r.payload)
  assert.deepEqual(await pageOf(A), [{ n: 1 }, { n: 3 }])
  assert.deepEqual(await pageOf(B), [{ n: 2 }])
  // ids come from one sequence: a cursor taken from the other user's rows still pages only the caller's own
  assert.deepEqual((await listRawPayloads(pool, B, { automation: 'shortcut', sinceId: a1.id, limit: 10 })).rows.map((r) => r.payload), [{ n: 2 }])
  assert.deepEqual((await listRawPayloads(pool, B, { automation: 'shortcut', sinceId: a2.id, limit: 10 })).rows.map((r) => r.payload), [])
  assert.equal(String((await listRawPayloads(pool, B, { automation: 'shortcut', sinceId: 0, limit: 10 })).rows[0].id), String(b1.id))
  assert.deepEqual((await lastRawPayloadAt(pool, A)), a2.received_at)
  await pool.query('DELETE FROM raw_payload WHERE user_id = $1', [A])
  assert.ok(await lastRawPayloadAt(pool, B), 'the other user keeps theirs')
  assert.equal(await lastRawPayloadAt(pool, A), null)
})

const ride = (/** @type {number} */ id, /** @type {string} */ name, /** @type {string} */ start, extra = {}) => ({ id, start_date_local: start, start_date: start, sport_type: 'Ride', name, has_heartrate: true, ...extra })

test('strava: the same activity id for two users is two rows; upsert, rename, newest start, HR rows, budget, token, athlete and devices stay per user', { skip }, async () => {
  assert.equal(await upsertActivities(pool, A, [ride(101, 'Mine', '2030-01-10T08:00:00Z', { device_name: 'Edge', gear_id: 'bA' })]), 1)
  assert.equal(await upsertActivities(pool, B, [ride(101, 'Theirs', '2030-02-20T08:00:00Z', { device_name: 'Wahoo', gear_id: 'bB' }), ride(102, 'Theirs 2', '2030-02-21T08:00:00Z')]), 2)
  const idsOf = async (/** @type {number} */ u) => (await listStravaActivities(pool, u, { sinceId: '0', limit: 10 })).map((r) => r.id)
  assert.deepEqual(await idsOf(A), ['101'])
  assert.deepEqual(await idsOf(B), ['101', '102'])
  assert.equal(String(await lastSyncedStart(pool, A)).includes('2030'), true)
  assert.notEqual(String(await lastSyncedStart(pool, A)), String(await lastSyncedStart(pool, B)), 'each user has their own newest start')

  // an edit replaces only the caller's row; a rename writes back only to the caller's row
  await upsertActivities(pool, A, [ride(101, 'Mine edited', '2030-01-10T08:00:00Z', { device_name: 'Edge', gear_id: 'bA' })])
  await renameStoredActivity(pool, B, 101, 'Renamed')
  const names = (await pool.query('SELECT user_id, name FROM strava_activity WHERE id = 101 ORDER BY user_id')).rows
  assert.deepEqual(names.map((r) => [Number(r.user_id), r.name]), [[A, 'Mine edited'], [B, 'Renamed']])
  // the sync cursor row exists for each user who synced
  assert.deepEqual((await pool.query('SELECT user_id FROM strava_sync_state ORDER BY user_id')).rows.map((r) => Number(r.user_id)), [A, B])

  // HR rows: same activity id, different answers, per-user pending list and budget
  assert.deepEqual((await pendingHrActivities(pool, A, 10)).map((p) => p.id), ['101'])
  assert.deepEqual((await pendingHrActivities(pool, B, 10)).map((p) => p.id), ['102', '101'])
  await saveHr(pool, A, '101', { status: 'ok', hist: { 120: 60 }, seconds: 60 })
  assert.deepEqual((await pendingHrActivities(pool, A, 10)).map((p) => p.id), [])
  assert.deepEqual((await pendingHrActivities(pool, B, 10)).map((p) => p.id), ['102', '101'], 'the other user still has 101 pending')
  await saveHr(pool, B, '101', { status: 'ok', hist: { 150: 30 }, seconds: 30 })
  assert.equal(await saveFailure(pool, B, '102', 1), 'retry')
  assert.deepEqual(await usedBudget(pool, A), { lastWindow: 1, lastDay: 1 })
  assert.deepEqual(await usedBudget(pool, B), { lastWindow: 2, lastDay: 2 })
  const hist = async (/** @type {number} */ u) => (await listStravaActivities(pool, u, { sinceId: '0', limit: 1 }))[0].hr_hist
  assert.deepEqual(await hist(A), { 120: 60 })
  assert.deepEqual(await hist(B), { 150: 30 })

  // refresh token: each user's own, never the other's
  assert.equal(await createTokenStore(pool, A).load(), null)
  await createTokenStore(pool, A).save('rt-a')
  await createTokenStore(pool, B).save('rt-b')
  await createTokenStore(pool, A).save('rt-a2')
  assert.equal(await createTokenStore(pool, A).load(), 'rt-a2')
  assert.equal(await createTokenStore(pool, B).load(), 'rt-b')

  // athlete snapshot, failure stamp, devices and gear ids
  assert.equal(await loadAthlete(pool, A), null)
  await saveAthlete(pool, A, { athlete: { id: 1 }, gear: { bikes: [{ id: 'bA' }], shoes: [] }, gearScopeMissing: false })
  await recordAthleteFailure(pool, B, Date.parse('2030-03-01T00:00:00Z'))
  assert.deepEqual((await loadAthlete(pool, A))?.athlete, { id: 1 })
  assert.equal((await loadAthlete(pool, B))?.fetched_at, null, 'B has only a failure stamp, no snapshot')
  assert.equal((await loadAthlete(pool, A))?.last_failure_at, null)
  assert.deepEqual((await listDevices(pool, A)).map((d) => d.name), ['Edge'])
  assert.deepEqual((await listDevices(pool, B)).map((d) => d.name), ['Wahoo'])
  assert.deepEqual(await activityGearIds(pool, A), ['bA'])
  assert.deepEqual(await activityGearIds(pool, B), ['bB'])
})

test('sync status: one row per user, trigger_seq only ever grows within the user, the other user is untouched', { skip }, async () => {
  /** @type {(seq: number, extra?: Partial<SyncStatusState>) => SyncStatusState} */
  const state = (seq, extra = {}) => ({ stravaOkAt: null, stravaError: null, stravaErrorAt: null, tokenSaveFailed: false, triggerAt: null, triggerSeq: seq, triggerError: null, triggerErrorSeq: null, ...extra })
  // user 1 keeps the row 003 seeded; a user created later has none until the first write
  assert.equal(Number((await loadSyncStatus(pool, A))?.trigger_seq), 0, 'the owner keeps the seeded row')
  assert.equal(await loadSyncStatus(pool, B), undefined, 'no row before the first write')
  await saveSyncStatus(pool, A, state(5, { stravaError: 'strava_auth' }))
  await saveSyncStatus(pool, B, state(9))
  await saveSyncStatus(pool, A, state(3))
  assert.equal(Number((await loadSyncStatus(pool, A))?.trigger_seq), 5, 'GREATEST keeps the higher seq of this user')
  assert.equal((await loadSyncStatus(pool, A))?.last_strava_error, null, 'the latest write replaces the other fields')
  assert.equal(Number((await loadSyncStatus(pool, B))?.trigger_seq), 9)
})

/** @type {(over?: Partial<ProductInput>) => ProductInput} */
const product = (over = {}) => /** @type {ProductInput} */ ({ name: 'Yogur', brand: null, store: 'mercadona', barcode: '8480000123456', unit: 'g', per100: { kcal: 60, protein: 10, carbs: 4, fat: 0.2 }, servingSize: 125, source: 'label', ...over })

test('food: the same barcode and request id for two users never collide; every read and change is the caller\'s own', { skip }, async () => {
  const store = createFoodStore(pool)
  const pa = await store.insertProduct(A, product({ name: 'Yogur A' }))
  const pb = await store.insertProduct(B, product({ name: 'Yogur B' })) // same barcode: unique per user, not global
  await assert.rejects(store.insertProduct(A, product({ name: 'Again' })), (/** @type {{ status?: number, code?: string }} */ e) => e.status === 409 && e.code === 'barcode_exists', 'a duplicate within one user is still a 409')
  assert.deepEqual((await store.listProducts(A)).map((p) => p.name), ['Yogur A'])
  assert.deepEqual((await store.listProducts(B)).map((p) => p.name), ['Yogur B'])
  // B's id is invisible to and untouchable by A
  assert.equal(await store.getProduct(A, pb.id), null)
  assert.deepEqual(await store.getProducts(A, [pa.id, pb.id]).then((r) => r.map((p) => p.name)), ['Yogur A'])
  assert.equal(await store.updateProduct(A, pb.id, product({ name: 'Hijacked', barcode: null })), null)
  assert.equal(await store.archiveProduct(A, pb.id), false)
  assert.equal(/** @type {any} */ (await store.getProduct(B, pb.id)).name, 'Yogur B')
  assert.equal(/** @type {any} */ (await store.getProduct(B, pb.id)).archived, false)
  // archiving the barcode frees it for that user only
  assert.equal(await store.archiveProduct(A, pa.id), true)
  assert.ok(await store.insertProduct(A, product({ name: 'Yogur A2' })))

  // recipes
  const recipe = (/** @type {string} */ name) => /** @type {RecipeInput} */ (/** @type {unknown} */ ({ name, kind: 'serving', servings: 2, ingredients: [] }))
  const ra = await store.insertRecipe(A, recipe('Bowl A'))
  const rb = await store.insertRecipe(B, recipe('Bowl B'))
  assert.deepEqual((await store.listRecipes(A)).map((r) => r.name), ['Bowl A'])
  assert.deepEqual((await store.listRecipes(B)).map((r) => r.name), ['Bowl B'])
  assert.equal(await store.getRecipe(A, rb.id), null)
  assert.equal(await store.updateRecipe(A, rb.id, recipe('Hijacked')), null)
  assert.equal(await store.archiveRecipe(A, rb.id), false)
  assert.equal(/** @type {any} */ (await store.getRecipe(B, rb.id)).name, 'Bowl B')
  assert.equal(/** @type {any} */ (await store.getRecipe(A, ra.id)).name, 'Bowl A')

  // log: the page's per-add request id is idempotent per user, and one user's retry never answers the other's row
  /** @type {(label: string) => LogInsert} */
  const entry = (label) => ({ date: '2030-01-10', meal: 'breakfast', refType: 'quick', refId: null, label, amount: 1, unit: 'serving', kcal: 100, protein: null, carbs: null, fat: null, requestId: 'req-00000001' })
  const ea = /** @type {any} */ (await store.insertLog(A, entry('mine')))
  const eb = /** @type {any} */ (await store.insertLog(B, entry('theirs')))
  assert.ok(ea && eb && ea.id !== eb.id, 'the same request id inserted for both users')
  assert.equal(await store.insertLog(A, entry('mine again')), null, 'a retry by the same user is deduplicated')
  assert.equal(/** @type {any} */ (await store.getLogByRequest(A, 'req-00000001')).label, 'mine')
  assert.equal(/** @type {any} */ (await store.getLogByRequest(B, 'req-00000001')).label, 'theirs')
  assert.deepEqual((await store.listLog(A, '2030-01-10')).map((e) => e.label), ['mine'])
  assert.deepEqual((await store.listLogRange(B, '2030-01-01', '2030-01-31')).map((e) => e.label), ['theirs'])
  assert.equal(await store.deleteLog(A, eb.id), false, 'A cannot delete B\'s entry')
  assert.deepEqual((await store.listLog(B, '2030-01-10')).map((e) => e.label), ['theirs'])
  assert.equal(await store.deleteLog(B, eb.id), true)
  assert.deepEqual((await store.listLog(A, '2030-01-10')).map((e) => e.label), ['mine'], 'B\'s delete left A alone')
})

test('settings and onboarding profile: one row per user, an update touches only the caller\'s', { skip }, async () => {
  const store = createFoodStore(pool)
  assert.deepEqual(await store.getSettings(A), { goal: null, targetWeightKg: null, locale: null, updatedAt: null })
  await store.updateSettings(A, { goal: 'cut', targetWeightKg: 70 })
  await store.updateSettings(B, { goal: 'bulk', locale: 'en' })
  const a = await store.getSettings(A)
  const b = await store.getSettings(B)
  assert.deepEqual([a.goal, a.targetWeightKg, a.locale], ['cut', 70, null])
  assert.deepEqual([b.goal, b.targetWeightKg, b.locale], ['bulk', null, 'en'])
  await store.updateSettings(A, { targetWeightKg: null })
  assert.equal((await store.getSettings(B)).goal, 'bulk')

  const cells = (/** @type {number} */ kcal) => Object.fromEntries(['rest', 'gym', 'hybrid', 'indoor', 'run', 'bike', 'bikeLong'].map((d) => [d, { kcal, p: 100, f: 50 }]))
  /** @type {(name: string, kcal: number) => OnboardingProfile} */
  const wizard = (name, kcal) => /** @type {OnboardingProfile} */ ({ name, sex: 'female', birthdate: '1995-03-02', heightCm: 165, weightKg: 60, activity: 'light', goals: ['maintain'], targets: { maintain: cells(kcal), cut: cells(kcal), bulk: cells(kcal) } })
  assert.equal(await store.getProfile(A), null)
  await store.putProfile(A, wizard('Ana', 1800))
  assert.equal(await store.getProfile(B), null, 'B has no onboarding row')
  await store.putProfile(B, wizard('Bea', 2000))
  assert.equal(/** @type {any} */ (await store.getProfile(A)).name, 'Ana')
  assert.equal(/** @type {any} */ (await store.getProfile(B)).name, 'Bea')
  assert.equal(/** @type {any} */ (await store.getProfile(A)).targets.maintain.rest.kcal, 1800)
  // each user's identity lives in that user's own profile document, with its own revision
  const docs = createDocumentStore(pool)
  assert.equal(/** @type {any} */ (await docs.get(A, 'profile')).data.name, 'Ana')
  assert.equal(/** @type {any} */ (await docs.get(B, 'profile')).data.name, 'Bea')
  await createProfileStore(pool).putProfile(A, wizard('Ana María', 1800))
  assert.equal(/** @type {any} */ (await docs.get(A, 'profile')).revision, 2)
  assert.equal(/** @type {any} */ (await docs.get(B, 'profile')).revision, 1, 'B\'s document was not written')
  // the start-up repair only moves the identity of the user it is asked for
  await pool.query("UPDATE app_profile SET data = data || '{\"name\": \"Old\"}'::jsonb WHERE user_id = $1", [B])
  assert.deepEqual(await moveIdentityToDocument(pool, A, quiet), { moved: [] })
  assert.equal(/** @type {any} */ (await docs.get(B, 'profile')).data.name, 'Bea')
  assert.deepEqual((await moveIdentityToDocument(pool, B, quiet)).moved, ['name'])
})

test('journal: the same date for two users is two days; delete, range and the disabled list stay per user', { skip }, async () => {
  const store = createJournalStore(pool)
  await store.putDay(A, { date: '2030-01-10', answers: { alcohol: 2 }, notes: null })
  await store.putDay(B, { date: '2030-01-10', answers: { alcohol: 0, lateCaffeine: true }, notes: 'ok' })
  await store.putDay(B, { date: '2030-01-12', answers: {}, notes: 'only B' })
  assert.deepEqual(/** @type {any} */ (await store.getDay(A, '2030-01-10')).answers, { alcohol: 2 })
  assert.deepEqual(/** @type {any} */ (await store.getDay(B, '2030-01-10')).answers, { alcohol: 0, lateCaffeine: true })
  assert.equal(await store.getDay(A, '2030-01-12'), null)
  assert.deepEqual((await store.listRange(A, '2030-01-01', '2030-01-31')).map((d) => d.date), ['2030-01-10'])
  assert.deepEqual((await store.listRange(B, '2030-01-01', '2030-01-31')).map((d) => d.date), ['2030-01-10', '2030-01-12'])
  await store.deleteDay(A, '2030-01-10')
  assert.equal(await store.getDay(A, '2030-01-10'), null)
  assert.ok(await store.getDay(B, '2030-01-10'), 'B\'s day of the same date is still there')
  await store.deleteDay(A, '2030-01-12') // not A's: a no-op
  assert.ok(await store.getDay(B, '2030-01-12'))
  assert.deepEqual(await store.setDisabled(A, ['alcohol']), ['alcohol'])
  assert.deepEqual(await store.getDisabled(B), [])
  assert.deepEqual(await store.setDisabled(B, ['nap', 'lateCaffeine']), ['nap', 'lateCaffeine'])
  assert.deepEqual(await store.getDisabled(A), ['alcohol'])
})

test('documents: the same kind for two users; each user\'s revision counts and conflicts on their own', { skip }, async () => {
  const store = createDocumentStore(pool)
  const first = /** @type {any} */ (await store.put(A, 'plan', { who: 'a' }, 0))
  const other = /** @type {any} */ (await store.put(B, 'plan', { who: 'b' }, 0))
  assert.deepEqual([first.revision, other.revision], [1, 1], 'the second user\'s first save is not blocked by the first user\'s row')
  assert.equal(await store.put(A, 'plan', { who: 'a' }, 0), null, 'a second first-save by the same user loses')
  assert.equal(/** @type {any} */ (await store.put(A, 'plan', { who: 'a2' }, 1)).revision, 2)
  assert.equal(await store.put(B, 'plan', { who: 'b?' }, 2), null, 'B\'s revision is 1, not A\'s 2')
  assert.deepEqual([/** @type {any} */ (await store.get(A, 'plan')).data, /** @type {any} */ (await store.get(B, 'plan')).data], [{ who: 'a2' }, { who: 'b' }])
  assert.equal(await store.get(A, 'training'), null)
  // concurrent saves of two users on the same expected revision both win (different rows); two of one user: one winner
  const both = await Promise.all([store.put(A, 'training', { n: 1 }, 0), store.put(B, 'training', { n: 2 }, 0)])
  assert.equal(both.filter(Boolean).length, 2)
  const race = await Promise.all([store.put(A, 'training', { n: 3 }, 1), store.put(A, 'training', { n: 4 }, 1)])
  assert.equal(race.filter(Boolean).length, 1)
  assert.equal(/** @type {any} */ (await store.get(B, 'training')).revision, 1)
})

const garmin = (/** @type {number} */ id, /** @type {string} */ gmt, extra = {}) => ({
  activityId: id, activityName: 'Secret', startTimeLocal: gmt.replace('08:', '09:'), startTimeGMT: gmt,
  activityType: { typeKey: 'indoor_cycling' }, duration: 3600, movingDuration: 3500, avgPower: 118, normPower: 125, averageHR: 140, maxHR: 170, ...extra
})

test('garmin: the same activity id for two users; workouts, pending list, export page and the sync state stay per user', { skip }, async () => {
  assert.equal(await upsertGarminActivities(pool, A, [garmin(1, '2030-03-01 08:00:00'), garmin(2, '2030-03-02 08:00:00')]), 2)
  assert.equal(await upsertGarminActivities(pool, B, [garmin(1, '2030-04-01 08:00:00', { avgPower: 200 })]), 1)
  assert.equal(await newestGarminStartMs(pool, A), Date.parse('2030-03-02T08:00:00Z'))
  assert.equal(await newestGarminStartMs(pool, B), Date.parse('2030-04-01T08:00:00Z'))
  assert.deepEqual((await pendingGarminWorkouts(pool, A, 10)).map((p) => p.id), ['2', '1'])
  assert.deepEqual((await pendingGarminWorkouts(pool, B, 10)).map((p) => p.id), ['1'])
  await saveGarminWorkout(pool, A, '1', [{ i: 1, intensity: 'ACTIVE', dur_type: 'TIME', dur: 60, target: 'POWER_3S', low: 1, high: 2, value: null }])
  assert.deepEqual((await pendingGarminWorkouts(pool, B, 10)).map((p) => p.id), ['1'], 'A\'s answer for activity 1 does not answer B\'s activity 1')
  assert.equal(await saveGarminWorkoutFailure(pool, B, '1', 1), 'retry')
  assert.deepEqual((await pendingGarminWorkouts(pool, A, 10)).map((p) => p.id), ['2'])
  const rowsA = await listGarminActivities(pool, A, { sinceId: '0', limit: 10 })
  const rowsB = await listGarminActivities(pool, B, { sinceId: '0', limit: 10 })
  assert.deepEqual(rowsA.map((r) => [r.id, r.plan_status, r.avg_power]), [['1', 'ok', 118], ['2', 'pending', 118]])
  assert.deepEqual(rowsB.map((r) => [r.id, r.plan_status, r.avg_power]), [['1', 'pending', 200]])
  // the sync state: created on the first write, per user
  assert.equal((await loadGarminState(pool, A)).historyComplete, false)
  await saveGarminHistoryComplete(pool, A)
  await saveGarminStatus(pool, B, { okAt: '2030-04-01T08:00:00.000Z', error: 'garmin_auth', errorAt: '2030-04-01T09:00:00.000Z' })
  assert.deepEqual(await loadGarminState(pool, A), { historyComplete: true, okAt: null, error: null, errorAt: null })
  assert.deepEqual(await loadGarminState(pool, B), { historyComplete: false, okAt: '2030-04-01T08:00:00.000Z', error: 'garmin_auth', errorAt: '2030-04-01T09:00:00.000Z' })
  // a composite foreign key: deleting A's activity 1 removes A's workout row only
  await pool.query('DELETE FROM garmin_activity WHERE user_id = $1 AND id = 1', [A])
  assert.deepEqual((await pool.query('SELECT user_id, activity_id FROM garmin_activity_workout ORDER BY user_id')).rows.map((r) => [Number(r.user_id), String(r.activity_id)]), [[B, '1']])
})

test('every store function refuses a missing or invalid user id before touching the database', { skip }, async () => {
  const before = (await pool.query('SELECT count(*)::int AS n FROM raw_payload')).rows[0].n
  for (const bad of [undefined, null, 0, -1, '1']) {
    const u = /** @type {any} */ (bad)
    await assert.rejects(insertRawPayload(pool, u, { source: 'x', automation: null, aggregation: null, period: null, sessionId: null, byteSize: 1, payload: {} }), TypeError)
    await assert.rejects(createFoodStore(pool).listProducts(u), TypeError)
    await assert.rejects(createJournalStore(pool).getDay(u, '2030-01-10'), TypeError)
    await assert.rejects(createDocumentStore(pool).get(u, 'plan'), TypeError)
    await assert.rejects(loadSyncStatus(pool, u), TypeError)
  }
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM raw_payload')).rows[0].n, before)
})
