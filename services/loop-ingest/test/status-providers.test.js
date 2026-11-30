/**
 * T5: `stravaConfigured`, `garminConfigured` and `garminKeyExpires` of GET /sync/status are PER USER (status.js `providers`,
 * createStatusFor `providersFor`): one user connected and another not, a failing lookup falling back to the static
 * values, /healthz following the owner, and a single-user install (static env values, no `providers`) answering as before.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createStatusFor, createSyncStatus } from '../src/status.js'

/** A pool answering the reads a status makes (no rows). Records the garmin state reads per user. */
function fakePool () {
  /** @type {number[]} */
  const garminReads = []
  return {
    garminReads,
    /** @param {string} sql @param {unknown[]} [values] */
    async query (sql, values = []) {
      if (/FROM garmin_sync_state/.test(sql)) { garminReads.push(/** @type {number} */ (values[0])); return { rows: [], rowCount: 0 } }
      if (/MAX\(received_at\)/.test(sql)) return { rows: [{ last: null }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }
  }
}
const db = (/** @type {ReturnType<typeof fakePool>} */ pool) => /** @type {any} */ (pool)

test('per user: one user connected to both providers (with their Garmin expiry), another to neither', async () => {
  const pool = fakePool()
  const live = createSyncStatus({ pool: db(pool), userId: 1, stravaConfigured: false, log: () => {} })
  /** @type {Record<number, { strava: boolean, garmin: boolean, garminKeyExpires: string | null }>} */
  const configured = { 2: { strava: true, garmin: true, garminKeyExpires: '2032-05-06' }, 3: { strava: false, garmin: false, garminKeyExpires: null } }
  const statusFor = createStatusFor({ pool: db(pool), defaultUserId: 1, defaultStatus: live, providersFor: (userId) => async () => configured[userId], log: () => {} })
  const two = await statusFor(2).snapshot()
  assert.deepEqual([two.stravaConfigured, two.garminConfigured, two.garminKeyExpires], [true, true, '2032-05-06'])
  const three = await statusFor(3).snapshot()
  assert.deepEqual([three.stravaConfigured, three.garminConfigured, three.garminKeyExpires], [false, false, null])
  assert.deepEqual(pool.garminReads, [2], 'the Garmin table is read only for the user who has Garmin')
})

test('the owner\'s live status follows its resolver too (a row of their own, or the env); /healthz degraded follows it', async () => {
  const pool = fakePool()
  let on = false
  const live = createSyncStatus({ pool: db(pool), userId: 1, stravaConfigured: false, providers: async () => ({ strava: on, garmin: false, garminKeyExpires: null }), log: () => {} })
  await live.load()
  assert.deepEqual(live.health(), { degraded: false })
  on = true
  await live.snapshot() // the first snapshot after load is cached 5 s: a new status shows the change
  const later = createSyncStatus({ pool: db(pool), userId: 1, stravaConfigured: false, providers: async () => ({ strava: on, garmin: false, garminKeyExpires: null }), log: () => {} })
  assert.equal((await later.snapshot()).stravaConfigured, true)
  assert.deepEqual(later.health(), { degraded: true, reason: 'strava_stale' }, 'configured and never succeeded counts as degraded')
})

test('a resolver that fails never fails the status: the static values answer, the failure is logged without detail of a credential', async () => {
  /** @type {string[]} */
  const lines = []
  const status = createSyncStatus({ pool: db(fakePool()), userId: 1, stravaConfigured: true, garminConfigured: true, garminKeyExpires: '2031-01-01', providers: async () => { throw new Error('db down') }, log: (l) => lines.push(l) })
  const snap = await status.snapshot()
  assert.deepEqual([snap.stravaConfigured, snap.garminConfigured, snap.garminKeyExpires], [true, true, '2031-01-01'])
  assert.ok(lines.some((l) => /provider_status_failed/.test(l)))
})

test('without a resolver (a single-user install, env values) the snapshot is exactly as before', async () => {
  const status = createSyncStatus({ pool: db(fakePool()), userId: 1, stravaConfigured: true, garminConfigured: true, garminKeyExpires: '2031-01-01', log: () => {} })
  const snap = await status.snapshot()
  assert.deepEqual([snap.stravaConfigured, snap.garminConfigured, snap.garminKeyExpires], [true, true, '2031-01-01'])
  const without = await createSyncStatus({ pool: db(fakePool()), userId: 1, stravaConfigured: false, log: () => {} }).snapshot()
  assert.deepEqual([without.stravaConfigured, without.garminConfigured, without.garminKeyExpires], [false, false, null])
})
