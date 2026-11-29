import test from 'node:test'
import assert from 'node:assert/strict'
import {
  upsertGarminActivities, newestGarminStartMs, pendingGarminWorkouts, saveGarminWorkout, saveGarminWorkoutFailure,
  listGarminActivities, toExportRow, loadGarminState, saveGarminHistoryComplete, saveGarminStatus
} from '../src/garmin-db.js'

/** @typedef {{ sql: string, values: readonly unknown[] }} Call */
/** A fake pool + client that records every statement and answers `rows` to SELECTs. @param {any[]} [rows] */
function fakePool (rows = []) {
  /** @type {Call[]} */
  const calls = []
  let released = 0
  const query = async (/** @type {string} */ sql, /** @type {readonly unknown[]} */ values = []) => {
    calls.push({ sql, values })
    return { rows: /^\s*SELECT/.test(sql) ? rows : [], rowCount: 0 }
  }
  const pool = /** @type {any} */ ({ calls, query, connect: async () => ({ query, release: () => { released++ } }), released: () => released })
  return pool
}

test('upsert: one transaction, the Contract columns from the summary, the summary as payload; invalid rows skipped', async () => {
  const pool = fakePool()
  const n = await upsertGarminActivities(pool, 1, [
    { activityId: 7, activityName: 'Name', startTimeLocal: '2030-03-01 09:00:00', startTimeGMT: '2030-03-01 08:00:00', activityType: { typeKey: 'indoor_cycling' }, duration: 3600.5, movingDuration: 3500, avgPower: 118, normPower: 125, averageHR: 140, maxHR: 170 },
    { activityId: 'x', startTimeLocal: '2030-03-01 09:00:00', startTimeGMT: '2030-03-01 08:00:00' },
    { activityId: 8, startTimeLocal: 'bad', startTimeGMT: '2030-03-01 08:00:00' }
  ])
  assert.equal(n, 1)
  const sqls = pool.calls.map((/** @type {Call} */ c) => c.sql.trim().split('\n')[0])
  assert.equal(sqls[0], 'BEGIN')
  assert.equal(sqls.at(-1), 'COMMIT')
  const insert = pool.calls.find((/** @type {Call} */ c) => /INSERT INTO garmin_activity/.test(c.sql))
  assert.match(insert.sql, /INSERT INTO garmin_activity \(user_id, id,[\s\S]*ON CONFLICT \(user_id, id\) DO UPDATE/)
  assert.deepEqual(insert.values.slice(0, 11), [1, '7', '2030-03-01T09:00:00', '2030-03-01T08:00:00Z', 'indoor_cycling', 3600.5, 3500, 118, 125, 140, 170])
  assert.equal(JSON.parse(String(insert.values[11])).activityName, 'Name', 'the summary is kept for later phases')
  assert.equal(pool.released(), 1)
})

test('upsert: a failing statement rolls back and rethrows', async () => {
  const pool = fakePool()
  const failing = { ...pool, connect: async () => ({ query: async (/** @type {string} */ sql) => { if (/INSERT/.test(sql)) throw new Error('db'); return { rows: [] } }, release: () => {} }) }
  await assert.rejects(upsertGarminActivities(failing, 1, [{ activityId: 1, startTimeLocal: '2030-03-01 09:00:00', startTimeGMT: '2030-03-01 08:00:00' }]), /db/)
})

test('newest start: MAX(start_utc) as epoch ms, null when empty', async () => {
  assert.equal(await newestGarminStartMs(fakePool([{ newest: new Date('2030-03-01T08:00:00Z') }]), 1), Date.parse('2030-03-01T08:00:00Z'))
  assert.equal(await newestGarminStartMs(fakePool([{ newest: null }]), 1), null)
})

test('workouts: pending = no row or a due retry, newest first; ok/none/retry/failed are stored', async () => {
  const pool = fakePool([{ id: '9', attempts: 2 }])
  assert.deepEqual(await pendingGarminWorkouts(pool, 1, 50), [{ id: '9', attempts: 2 }])
  assert.match(pool.calls[0].sql, /LEFT JOIN garmin_activity_workout/)
  assert.match(pool.calls[0].sql, /status = 'retry'/)
  assert.match(pool.calls[0].sql, /ORDER BY a\.start_utc DESC/)
  assert.equal(pool.calls[0].values[0], 50)
  assert.match(pool.calls[0].sql, /LEFT JOIN garmin_activity_workout w ON w\.user_id = a\.user_id AND w\.activity_id = a\.id/)
  assert.match(pool.calls[0].sql, /WHERE a\.user_id = \$4/)
  assert.equal(pool.calls[0].values[3], 1, 'the user id reaches the SQL')

  const w = fakePool()
  await saveGarminWorkout(w, 1, '9', /** @type {any} */ ([{ i: 1 }]))
  await saveGarminWorkout(w, 1, '10', null)
  assert.deepEqual(w.calls[0].values, ['9', 'ok', '[{"i":1}]', 1])
  assert.deepEqual(w.calls[1].values, ['10', 'none', null, 1])
  assert.equal(await saveGarminWorkoutFailure(w, 1, '11', 1), 'retry')
  assert.equal(await saveGarminWorkoutFailure(w, 1, '11', 5), 'failed')
})

test('export query: parameterized, ascending by id, never a name or the payload', async () => {
  const pool = fakePool([])
  await listGarminActivities(pool, 1, { sinceId: '10', limit: 5 })
  const { sql, values } = pool.calls[0]
  assert.deepEqual(values, ['10', 5, 1])
  assert.match(sql, /a\.user_id = \$3 AND a\.id > \$1/)
  assert.match(sql, /LEFT JOIN garmin_activity_workout w ON w\.user_id = a\.user_id AND w\.activity_id = a\.id/)
  assert.match(sql, /ORDER BY a\.id ASC/)
  assert.match(sql, /LIMIT \$2/)
  assert.doesNotMatch(sql, /payload|name|notes|SELECT \*/i)
})

test('export row: exactly the Contract shape; plan only when ok; pending when no answer yet or retrying', () => {
  const base = { id: '7', start_local: '2030-03-01T09:00:00', start_utc: '2030-03-01T08:00:00Z', type: 'indoor_cycling', duration_s: 3600, avg_power: 118, norm_power: 125, avg_hr: 140, max_hr: 170 }
  const steps = [{ i: 1, intensity: 'ACTIVE', dur_type: 'TIME', dur: 4200, target: 'POWER_3S', low: 125, high: 135, value: null }]
  const ok = toExportRow({ ...base, plan_status: 'ok', steps })
  assert.deepEqual(Object.keys(ok), ['id', 'start_local', 'start_utc', 'type', 'duration_s', 'avg_power', 'norm_power', 'avg_hr', 'max_hr', 'plan_status', 'plan'])
  assert.deepEqual(ok.plan, { steps })
  assert.equal(ok.plan_status, 'ok')
  assert.deepEqual(toExportRow({ ...base, plan_status: 'none', steps: null }).plan, null)
  assert.equal(toExportRow({ ...base, plan_status: null, steps: null }).plan_status, 'pending')
  assert.equal(toExportRow({ ...base, plan_status: 'retry', steps: null }).plan_status, 'pending')
  assert.equal(toExportRow({ ...base, plan_status: 'failed', steps: null }).plan_status, 'none')
  // a stored step carrying an unexpected field (a name) never reaches the export
  const leaky = toExportRow({ ...base, plan_status: 'ok', steps: [{ ...steps[0], notes: 'coach', stepName: 'x' }] })
  assert.ok(!JSON.stringify(leaky).includes('coach') && !JSON.stringify(leaky).includes('stepName'))
  // numbers: null when absent or not numeric
  assert.equal(toExportRow({ ...base, avg_power: null, plan_status: 'none', steps: null }).avg_power, null)
})

test('sync state: read, history-complete and the status write are per user (the row is created on the first write)', async () => {
  const pool = fakePool([{ history_complete: true, ok_at: null, error: null, error_at: null }])
  assert.deepEqual(await loadGarminState(pool, 1), { historyComplete: true, okAt: null, error: null, errorAt: null })
  assert.match(pool.calls[0].sql, /FROM garmin_sync_state WHERE user_id = \$1/)
  assert.deepEqual(pool.calls[0].values, [1])
  await saveGarminHistoryComplete(pool, 1)
  assert.match(pool.calls[1].sql, /INSERT INTO garmin_sync_state \(user_id, history_complete\) VALUES \(\$1, true\)\s+ON CONFLICT \(user_id\) DO UPDATE SET history_complete = true/)
  assert.deepEqual(pool.calls[1].values, [1])
  await saveGarminStatus(pool, 1, { okAt: '2030-03-01T08:00:00.000Z', error: null, errorAt: null })
  assert.match(pool.calls[2].sql, /INSERT INTO garmin_sync_state \(user_id, ok_at, error, error_at\) VALUES \(\$4, \$1, \$2, \$3\)\s+ON CONFLICT \(user_id\)/)
  assert.deepEqual(pool.calls[2].values, ['2030-03-01T08:00:00.000Z', null, null, 1])
})

test('every Garmin store function refuses a missing or invalid user id before any query (no default user)', async () => {
  const pool = fakePool()
  for (const bad of [undefined, null, 0, -1, 1.5, '1']) {
    const u = /** @type {any} */ (bad)
    for (const call of [
      () => upsertGarminActivities(pool, u, []), () => newestGarminStartMs(pool, u), () => loadGarminState(pool, u),
      () => saveGarminHistoryComplete(pool, u), () => saveGarminStatus(pool, u, { okAt: null, error: null, errorAt: null }),
      () => pendingGarminWorkouts(pool, u, 1), () => saveGarminWorkout(pool, u, '1', null), () => saveGarminWorkoutFailure(pool, u, '1', 1),
      () => listGarminActivities(pool, u, { sinceId: '0', limit: 1 })
    ]) await assert.rejects(call, TypeError, String(bad))
  }
  assert.deepEqual(pool.calls, [])
})
