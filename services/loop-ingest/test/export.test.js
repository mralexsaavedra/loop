import test from 'node:test'
import assert from 'node:assert/strict'
import { insertRawPayload, lastRawPayloadAt } from '../src/raw-payload-db.js'
import {
  parseExportQuery, listRawPayloads, createExportHandler, EXPORT_PAGE_BYTES,
  parsePaging, listStravaActivities, createStravaExportHandler, createGarminExportHandler
} from '../src/export.js'

/** @typedef {import('../src/http.js').HttpError} HttpError @typedef {import('../src/db.js').Queryable} Queryable */
/** @typedef {import('node:http').IncomingMessage} Req @typedef {import('node:http').ServerResponse} Res */
/** One recorded statement. @typedef {{ sql: string, values: readonly unknown[] }} Call */

const TOKEN = 'a'.repeat(64)
const params = (/** @type {string} */ qs) => new URL(`http://x/export/raw?${qs}`).searchParams

test('parses a full export query', () => {
  assert.deepEqual(parseExportQuery(params('automation=my-shortcut&since_id=12&limit=50')),
    { automation: 'my-shortcut', sinceId: '12', limit: 50 })
})

test('defaults since_id to 0 and caps the limit', () => {
  assert.deepEqual(parseExportQuery(params('automation=a')), { automation: 'a', sinceId: '0', limit: 500 })
  assert.equal(parseExportQuery(params('automation=a&limit=99999')).limit, 1000)
})

test('rejects a missing automation or non-numeric ids', () => {
  for (const qs of ['', 'automation=', 'automation=a&since_id=-1', 'automation=a&since_id=1;drop',
    'automation=a&limit=0', 'automation=a&limit=abc']) {
    assert.throws(() => parseExportQuery(params(qs)), (/** @type {HttpError} */ err) => err.status === 400, qs)
  }
})

/** A pool stand-in with only query(), answering `rows` to every statement. @param {unknown[]} rows */
function fakePool (rows) {
  /** @type {Call[]} */
  const calls = []
  /** @type {unknown} */
  const pool = { calls, query: async (/** @type {string} */ sql, /** @type {readonly unknown[]} */ values) => { calls.push({ sql, values }); return { rows } } }
  return /** @type {Queryable & { calls: Call[] }} */ (pool)
}

/** A stored raw payload row. @typedef {{ id: string, received_at: string, byte_size: number, payload: unknown }} Stored */

/** A fake pool for the two-step raw export: the id + byte_size scan, then the payloads up to the chosen id.
 * @param {Stored[]} stored */
function rawPool (stored) {
  /** @type {Call[]} */
  const calls = []
  /** @type {unknown} */
  const pool = {
    calls,
    /** @param {string} sql @param {[string, string, number | string]} values automation, since id, then the limit (scan) or the last id */
    query: async (sql, values) => {
      calls.push({ sql, values })
      const after = stored.filter((r) => BigInt(r.id) > BigInt(values[1]))
      if (/byte_size/.test(sql)) return { rows: after.slice(0, /** @type {number} */ (values[2])).map((r) => ({ id: r.id, byte_size: r.byte_size })) }
      return { rows: after.filter((r) => BigInt(r.id) <= BigInt(values[2])).map(({ id, received_at: at, payload }) => ({ id, received_at: at, payload })) }
    }
  }
  return /** @type {Queryable & { calls: Call[] }} */ (pool)
}
const MB = 1024 * 1024
const stored = (/** @type {number[]} */ sizes) => sizes.map((size, i) => ({ id: String(13 + i), received_at: 't', byte_size: size, payload: { n: i } }))

test('lists payloads with parameterized, id-ordered queries', async () => {
  const pool = rawPool(stored([100]))
  const page = await listRawPayloads(pool, 1, { automation: 'a', sinceId: '12', limit: 5 })
  assert.deepEqual(page, { rows: [{ id: '13', received_at: 't', payload: { n: 0 } }], more: false })
  assert.deepEqual(pool.calls[0].values, ['a', '12', 5, 1])
  assert.match(pool.calls[0].sql, /user_id = \$4 AND automation = \$1/)
  assert.match(pool.calls[0].sql, /id > \$2/)
  assert.match(pool.calls[0].sql, /ORDER BY id ASC/)
  assert.match(pool.calls[0].sql, /LIMIT \$3/)
  assert.doesNotMatch(pool.calls[0].sql, /\bpayload\b/, 'the scan reads sizes, never the payloads')
  assert.deepEqual(pool.calls[1].values, ['a', '12', '13', 1], 'the payload read is scoped to the user too')
  assert.match(pool.calls[1].sql, /user_id = \$4/)
  assert.match(pool.calls[1].sql, /id <= \$3/)
})

test('a page stops once its payloads pass the byte budget (32 MB): the row that crosses it is the last, `more` says the rest is there', async () => {
  assert.equal(EXPORT_PAGE_BYTES, 32 * MB)
  const pool = rawPool(stored([10 * MB, 10 * MB, 10 * MB, 10 * MB, 10 * MB]))
  const page = await listRawPayloads(pool, 1, { automation: 'a', sinceId: '12', limit: 500 })
  assert.deepEqual(page.rows.map((r) => r.id), ['13', '14', '15', '16'], '30 MB before the 4th row: it is still sent; 40 MB before the 5th')
  assert.equal(page.more, true)
  const rest = await listRawPayloads(pool, 1, { automation: 'a', sinceId: '16', limit: 500 })
  assert.deepEqual([rest.rows.map((r) => r.id), rest.more], [['17'], false])
})

test('a single payload over the budget is still returned on its own (the cursor always advances)', async () => {
  const pool = rawPool(stored([40 * MB, 1]))
  const page = await listRawPayloads(pool, 1, { automation: 'a', sinceId: '0', limit: 500, maxBytes: 32 * MB })
  assert.deepEqual([page.rows.map((r) => r.id), page.more], [['13'], true])
})

test('more is false on a full row-limited page (the client pages on as before) and on an empty one', async () => {
  const full = await listRawPayloads(rawPool(stored([1, 1, 1])), 1, { automation: 'a', sinceId: '0', limit: 2 })
  assert.deepEqual([full.rows.length, full.more], [2, false])
  const empty = await listRawPayloads(rawPool([]), 1, { automation: 'a', sinceId: '0', limit: 2 })
  assert.deepEqual(empty, { rows: [], more: false })
})

/** What the stand-in recorded; `headers` is read only after writeHead set it, `body` is the parsed JSON.
 * @typedef {{ status: number | null, headers: Record<string, unknown>, body: any }} Recorded */

/** A response stand-in (only writeHead and end). @returns {Res & Recorded} */
function fakeRes () {
  return /** @type {Res & Recorded} */ (/** @type {unknown} */ ({
    status: null,
    body: null,
    headers: null,
    /** @this {Recorded} @param {number} status @param {Record<string, unknown>} [headers] */
    writeHead (status, headers = {}) { this.status = status; this.headers = headers },
    /** @this {Recorded} @param {string} payload */
    end (payload) { this.body = JSON.parse(payload) }
  }))
}

test('export handler rejects requests without the bearer token', async () => {
  const pool = fakePool([])
  const handle = createExportHandler({ pool, token: TOKEN, log: () => {} })
  const res = fakeRes()
  await handle(/** @type {Req} */ (/** @type {unknown} */ ({ headers: {} })), res, new URL('http://x/export/raw?automation=a'))
  assert.equal(res.status, 401)
  assert.equal(pool.calls.length, 0, 'no query before auth')
})

test('export handler returns rows and logs counts only', async () => {
  /** @type {string[]} */
  const logged = []
  const pool = rawPool([{ id: '3', received_at: 't', byte_size: 30, payload: { hrv: 'secret-values' } }])
  const handle = createExportHandler({ pool, token: TOKEN, log: (line) => logged.push(line) })
  const res = fakeRes()
  await handle(/** @type {Req} */ (/** @type {unknown} */ ({ headers: { authorization: `Bearer ${TOKEN}` } })), res,
    new URL('http://x/export/raw?automation=a&since_id=2'))
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, [{ id: '3', received_at: 't', payload: { hrv: 'secret-values' } }], 'the body stays a plain array')
  assert.equal(res.headers['x-has-more'], 'false')
  assert.equal(logged.length, 1)
  assert.ok(!logged[0].includes('secret-values'), 'payload contents never logged')
})

test('export handler answers 400 on a bad query', async () => {
  const handle = createExportHandler({ pool: fakePool([]), token: TOKEN, log: () => {} })
  const res = fakeRes()
  await handle(/** @type {Req} */ (/** @type {unknown} */ ({ headers: { authorization: `Bearer ${TOKEN}` } })), res, new URL('http://x/export/raw'))
  assert.equal(res.status, 400)
})

// ---- /export/strava -----------------------------------------------------------------------

test('parsePaging defaults since_id to 0 and the limit to 500, caps at 1000', () => {
  assert.deepEqual(parsePaging(params('')), { sinceId: '0', limit: 500 })
  assert.equal(parsePaging(params('limit=99999')).limit, 1000)
  assert.deepEqual(parsePaging(params('since_id=42&limit=10')), { sinceId: '42', limit: 10 })
})

test('parsePaging rejects a non-numeric/negative since_id or a non-positive limit', () => {
  for (const qs of ['since_id=-1', 'since_id=1;drop', 'limit=0', 'limit=abc', 'limit=-5']) {
    assert.throws(() => parsePaging(params(qs)), (/** @type {HttpError} */ err) => err.status === 400, qs)
  }
})

test('parseExportQuery still requires automation and reuses parsePaging for since_id/limit', () => {
  assert.deepEqual(parseExportQuery(params('automation=a&since_id=12&limit=50')),
    { automation: 'a', sinceId: '12', limit: 50 })
  assert.throws(() => parseExportQuery(params('automation=a&limit=0')), (/** @type {HttpError} */ err) => err.status === 400)
})

test('lists strava activities with a parameterized, id-ordered query exposing only safe fields', async () => {
  const pool = fakePool([{
    id: '99', start_local: '2026-08-20T07:00:00', sport_type: 'Run',
    moving_time: 1800, elapsed_time: 1900, distance: 5000, average_heartrate: 150, max_heartrate: 172
  }])
  const rows = await listStravaActivities(pool, 1, { sinceId: '10', limit: 5 })
  assert.equal(rows.length, 1)
  assert.deepEqual(pool.calls[0].values, ['10', 5, 1])
  assert.match(pool.calls[0].sql, /WHERE user_id = \$3 AND id > \$1/)
  assert.match(pool.calls[0].sql, /h\.user_id = strava_activity\.user_id AND h\.activity_id = strava_activity\.id/, 'the HR join stays inside the user')
  assert.match(pool.calls[0].sql, /ORDER BY id ASC/)
  assert.match(pool.calls[0].sql, /LIMIT \$2/)
  assert.match(pool.calls[0].sql, /payload->>'start_date_local'/)
  assert.match(pool.calls[0].sql, /payload->'moving_time'/)
  assert.match(pool.calls[0].sql, /payload->'suffer_score' AS suffer_score/)
  assert.match(pool.calls[0].sql, /payload->'kilojoules' AS kilojoules/)
  assert.match(pool.calls[0].sql, /payload->'total_elevation_gain' AS total_elevation_gain/)
  assert.doesNotMatch(pool.calls[0].sql, /\bname\b/)
  assert.doesNotMatch(pool.calls[0].sql, /SELECT \*/)
})

test('strava export handler rejects requests without the bearer token before any query', async () => {
  const pool = fakePool([])
  const handle = createStravaExportHandler({ pool, token: TOKEN, log: () => {} })
  const res = fakeRes()
  await handle(/** @type {Req} */ (/** @type {unknown} */ ({ headers: {} })), res, new URL('http://x/export/strava'))
  assert.equal(res.status, 401)
  assert.equal(pool.calls.length, 0, 'no query before auth')
})

test('strava export handler answers 400 on a bad since_id/limit', async () => {
  const handle = createStravaExportHandler({ pool: fakePool([]), token: TOKEN, log: () => {} })
  const res = fakeRes()
  await handle(/** @type {Req} */ (/** @type {unknown} */ ({ headers: { authorization: `Bearer ${TOKEN}` } })), res, new URL('http://x/export/strava?since_id=-1'))
  assert.equal(res.status, 400)
})

test('strava export handler returns 200 and logs counts + since_id only, never field values', async () => {
  /** @type {string[]} */
  const logged = []
  const pool = fakePool([{ id: '99', start_local: '2026-08-20T07:00:00', sport_type: 'Run', moving_time: 1800, elapsed_time: 1900, distance: 5000, average_heartrate: 150, max_heartrate: 172 }])
  const handle = createStravaExportHandler({ pool, token: TOKEN, log: (line) => logged.push(line) })
  const res = fakeRes()
  await handle(/** @type {Req} */ (/** @type {unknown} */ ({ headers: { authorization: `Bearer ${TOKEN}` } })), res, new URL('http://x/export/strava?since_id=5'))
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, pool.calls.length ? [{ id: '99', start_local: '2026-08-20T07:00:00', sport_type: 'Run', moving_time: 1800, elapsed_time: 1900, distance: 5000, average_heartrate: 150, max_heartrate: 172 }] : [])
  assert.equal(logged.length, 1)
  const parsed = JSON.parse(logged[0])
  assert.equal(parsed.event, 'exported')
  assert.equal(parsed.since_id, '5')
  assert.equal(parsed.count, 1)
  assert.ok(!logged[0].includes('150'), 'field values never logged')
})

test('strava export passes suffer_score/kilojoules through, and null when the activity has none', async () => {
  const pool = fakePool([
    { id: '1', start_local: '2026-08-20T07:00:00', sport_type: 'Run', moving_time: 1800, suffer_score: 87, kilojoules: null },
    { id: '2', start_local: '2026-08-21T07:00:00', sport_type: 'Ride', moving_time: 3600, suffer_score: null, kilojoules: 640.5 }
  ])
  const rows = await listStravaActivities(pool, 1, { sinceId: '0', limit: 5 })
  assert.equal(rows[0].suffer_score, 87)
  assert.equal(rows[0].kilojoules, null)
  assert.equal(rows[1].suffer_score, null)
  assert.equal(rows[1].kilojoules, 640.5)
})

test('strava export passes total_elevation_gain through (metres), null when the activity has none', async () => {
  const pool = fakePool([
    { id: '1', start_local: '2026-08-20T07:00:00', sport_type: 'Ride', moving_time: 3600, total_elevation_gain: 412.4 },
    { id: '2', start_local: '2026-08-21T07:00:00', sport_type: 'VirtualRide', moving_time: 3600, total_elevation_gain: null }
  ])
  const rows = await listStravaActivities(pool, 1, { sinceId: '0', limit: 5 })
  assert.equal(rows[0].total_elevation_gain, 412.4)
  assert.equal(rows[1].total_elevation_gain, null)
})

test('strava export exposes the UTC start and device_watts (ride window + real power for the energy correction)', async () => {
  const pool = fakePool([])
  await listStravaActivities(pool, 1, { sinceId: '0', limit: 5 })
  assert.match(pool.calls[0].sql, /payload->>'start_date' AS start_utc/)
  assert.match(pool.calls[0].sql, /payload->'device_watts' AS device_watts/)
})

test('strava export exposes the trainer flag (indoor ride)', async () => {
  const pool = fakePool([])
  await listStravaActivities(pool, 1, { sinceId: '0', limit: 5 })
  assert.match(pool.calls[0].sql, /payload->'trainer' AS trainer/)
})

test('strava export carries the HR histogram (hr_hist) of the activity, only for an ok row, never the stream', async () => {
  const pool = fakePool([{ id: '1', start_local: '2026-08-20T07:00:00', sport_type: 'Run', moving_time: 600, hr_hist: { 150: 600 } }])
  const rows = await listStravaActivities(pool, 1, { sinceId: '0', limit: 5 })
  assert.deepEqual(rows[0].hr_hist, { 150: 600 })
  const sql = pool.calls[0].sql
  assert.match(sql, /SELECT h\.hr_hist FROM strava_activity_hr h/)
  assert.match(sql, /h\.activity_id = strava_activity\.id AND h\.status = 'ok'\) AS hr_hist/)
  assert.doesNotMatch(sql, /stream/)
})

test('export handler: a byte-capped page answers X-Has-More: true and logs it', async () => {
  /** @type {unknown[]} */
  const logged = []
  const handle = createExportHandler({ pool: rawPool(stored([40 * MB, 1])), token: TOKEN, log: (line) => logged.push(JSON.parse(line)) })
  const res = fakeRes()
  await handle(/** @type {Req} */ (/** @type {unknown} */ ({ headers: { authorization: `Bearer ${TOKEN}` } })), res, new URL('http://x/export/raw?automation=a'))
  assert.deepEqual([res.status, res.body.map((/** @type {{ id: string }} */ r) => r.id), res.headers['x-has-more']], [200, ['13'], 'true'])
  assert.deepEqual(logged, [{ event: 'exported', automation: 'a', since_id: '0', count: 1, more: true }])
})

/** @param {Record<string, string>} [headers] */
const reqWith = (headers = { authorization: `Bearer ${TOKEN}` }) => /** @type {Req} */ (/** @type {unknown} */ ({ headers }))

test('garmin export: 401 without the bearer and 400 on bad paging, before any query', async () => {
  const pool = fakePool([])
  const handle = createGarminExportHandler({ pool, token: TOKEN, configured: true, available: () => true, log: () => {} })
  const res = fakeRes()
  await handle(reqWith({}), res, new URL('http://x/export/garmin'))
  assert.equal(res.status, 401)
  const bad = fakeRes()
  await handle(reqWith(), bad, new URL('http://x/export/garmin?limit=0'))
  assert.equal(bad.status, 400)
  assert.equal(pool.calls.length, 0)
})

test('garmin export: unconfigured answers 200 [] without a query; migration unavailable answers 503', async () => {
  const pool = fakePool([])
  const off = fakeRes()
  await createGarminExportHandler({ pool, token: TOKEN, configured: false, available: () => false, log: () => {} })(reqWith(), off, new URL('http://x/export/garmin'))
  assert.equal(off.status, 200)
  assert.deepEqual(off.body, [])
  const down = fakeRes()
  await createGarminExportHandler({ pool, token: TOKEN, configured: true, available: () => false, log: () => {} })(reqWith(), down, new URL('http://x/export/garmin'))
  assert.equal(down.status, 503)
  assert.deepEqual(down.body, { error: 'garmin_unavailable' })
  assert.equal(pool.calls.length, 0)
})

test('garmin export: the Contract rows, paged ascending by since_id, logs counts only, no names / notes / payload', async () => {
  /** @type {string[]} */
  const logged = []
  const pool = fakePool([{
    id: '7', start_local: '2030-03-01T09:00:00', start_utc: '2030-03-01T08:00:00Z', type: 'indoor_cycling', duration_s: 3600,
    avg_power: 118, norm_power: 125, avg_hr: 140, max_hr: 170, plan_status: 'ok',
    steps: [{ i: 1, intensity: 'ACTIVE', dur_type: 'TIME', dur: 4200, target: 'POWER_3S', low: 125, high: 135, value: null, notes: 'coach' }],
    activityName: 'My ride', payload: { activityName: 'My ride' }
  }])
  const handle = createGarminExportHandler({ pool, token: TOKEN, configured: true, available: () => true, log: (l) => logged.push(l) })
  const res = fakeRes()
  await handle(reqWith(), res, new URL('http://x/export/garmin?since_id=5&limit=10'))
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, [{
    id: '7', start_local: '2030-03-01T09:00:00', start_utc: '2030-03-01T08:00:00Z', type: 'indoor_cycling', duration_s: 3600,
    avg_power: 118, norm_power: 125, avg_hr: 140, max_hr: 170, plan_status: 'ok',
    plan: { steps: [{ i: 1, intensity: 'ACTIVE', dur_type: 'TIME', dur: 4200, target: 'POWER_3S', low: 125, high: 135, value: null }] }
  }])
  assert.deepEqual(pool.calls[0].values, ['5', 10, 1])
  assert.match(pool.calls[0].sql, /ORDER BY a\.id ASC/)
  assert.deepEqual(JSON.parse(logged[0]), { event: 'exported', source: 'garmin', since_id: '5', count: 1 })
})

test('raw payload store: insert and the newest receipt time are per user; a missing or invalid user id throws before any query', async () => {
  const pool = fakePool([{ id: '1', received_at: new Date(0), last: null }])
  await insertRawPayload(pool, 1, { source: 'health-auto-export', automation: 'a', aggregation: null, period: null, sessionId: null, byteSize: 2, payload: {} })
  assert.match(pool.calls[0].sql, /INSERT INTO raw_payload \(user_id, source,/)
  assert.equal(pool.calls[0].values[0], 1, 'the user id comes first')
  await lastRawPayloadAt(pool, 1)
  assert.match(pool.calls[1].sql, /FROM raw_payload WHERE user_id = \$1/)
  assert.deepEqual(pool.calls[1].values, [1])
  const untouched = fakePool([])
  for (const bad of [undefined, null, 0, -1, 1.5, '1']) {
    const u = /** @type {any} */ (bad)
    await assert.rejects(insertRawPayload(untouched, u, { source: 's', automation: null, aggregation: null, period: null, sessionId: null, byteSize: 1, payload: {} }), TypeError, String(bad))
    await assert.rejects(listRawPayloads(untouched, u, { automation: 'a', sinceId: '0', limit: 1 }), TypeError, String(bad))
    await assert.rejects(lastRawPayloadAt(untouched, u), TypeError, String(bad))
    await assert.rejects(listStravaActivities(untouched, u, { sinceId: '0', limit: 1 }), TypeError, String(bad))
  }
  assert.deepEqual(untouched.calls, [])
})
