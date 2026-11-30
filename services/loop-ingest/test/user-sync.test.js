// Per-user sync triggers and the periodic build's user list (user-sync.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTriggerFor, createDueUsers } from '../src/user-sync.js'
import { createSyncTrigger } from '../src/trigger.js'
import { createSyncStatus, createStatusFor } from '../src/status.js'

/** A pool answering the reads and writes of status.js from per-user rows kept in memory. */
function memoryPool (/** @type {Record<number, number>} */ seqs = {}) {
  /** @type {Record<number, { trigger_seq: number }>} */
  const rows = {}
  for (const [id, seq] of Object.entries(seqs)) rows[Number(id)] = { trigger_seq: seq }
  /** @type {Array<[string, number]>} */
  const queries = []
  return {
    rows,
    queries,
    /** @param {string} sql @param {any[]} [values] */
    async query (sql, values = []) {
      if (/INSERT INTO sync_status/.test(sql)) { const id = Number(values[8]); rows[id] = { trigger_seq: Math.max(rows[id]?.trigger_seq ?? 0, Number(values[4])) }; queries.push(['save', id]); return { rows: [] } }
      if (/FROM sync_status/.test(sql)) { queries.push(['load', Number(values[0])]); return { rows: rows[Number(values[0])] ? [rows[Number(values[0])]] : [] } }
      return { rows: [] }
    }
  }
}
const db = (/** @type {any} */ pool) => /** @type {any} */ (pool)

/** The pieces server.js composes. */
function compose (/** @type {{ seqs?: Record<number, number>, perUser?: boolean }} */ { seqs = { 1: 41, 2: 7 }, perUser = true } = {}) {
  const pool = memoryPool(seqs)
  const defaultStatus = createSyncStatus({ pool: db(pool), userId: 1, stravaConfigured: false, log: () => {} })
  const statusFor = createStatusFor({ pool: db(pool), defaultUserId: 1, defaultStatus, log: () => {} })
  /** @type {[number, number][]} */
  const written = []
  const defaultTrigger = createSyncTrigger({ runStrava: null, writeTrigger: async (seq) => { written.push([1, seq]) }, status: defaultStatus, log: () => {} })
  const triggerFor = createTriggerFor({ defaultUserId: 1, defaultTrigger, statusFor, writeTriggerFor: (userId) => async (seq) => { written.push([userId, seq]) }, perUser, log: () => {} })
  return { pool, defaultStatus, statusFor, defaultTrigger, triggerFor, written }
}

test('triggerFor: the default user keeps THE default trigger; another user gets their own, kept', async () => {
  const { defaultTrigger, triggerFor } = compose()
  assert.equal(triggerFor(1), defaultTrigger)
  const two = triggerFor(2)
  assert.notEqual(two, defaultTrigger)
  assert.equal(triggerFor(2), two)
  for (const bad of [0, -1, 1.5, NaN, /** @type {any} */ ('2'), /** @type {any} */ (null), undefined]) assert.throws(() => triggerFor(/** @type {any} */ (bad)), TypeError, String(bad))
})

test('two users click: each gets the next number of THEIR OWN sequence, the build is requested for them, and coalescing is per user', async () => {
  const { pool, triggerFor, defaultStatus, written } = compose({ seqs: { 1: 41, 2: 7 } })
  await defaultStatus.load()
  await triggerFor.ready(2)
  const a = triggerFor(1).handle()
  const b = triggerFor(2).handle()
  assert.deepEqual(a.body, { ok: true, seq: 42, coalesced: false, strava: 'disabled' })
  assert.deepEqual(b.body, { ok: true, seq: 8, coalesced: false, strava: 'disabled' })
  // a second click of user 2 coalesces onto user 2's pending seq (user 1's click has nothing to do with it)
  const c = triggerFor(2).handle()
  const body = /** @type {{ seq: number, deferred?: boolean }} */ (c.body)
  assert.equal(body.seq === 8 || body.deferred === true, true)
  await Promise.all([a.done, b.done])
  assert.deepEqual(written.sort(), [[1, 42], [2, 8]])
  // each user's number is persisted on their own row
  assert.equal(pool.rows[1].trigger_seq, 42)
  assert.equal(pool.rows[2].trigger_seq, 8)
})

test('ready(userId) loads that user\'s status once per call; for the owner it does nothing (loaded at start-up)', async () => {
  const { pool, triggerFor } = compose()
  assert.equal(triggerFor.ready(1), undefined)
  assert.deepEqual(pool.queries, [])
  await triggerFor.ready(2)
  assert.deepEqual(pool.queries, [['load', 2]])
})

test('user N\'s sequence is seeded from their own site dir\'s status.json and their own row, never from the owner\'s', async () => {
  const pool = memoryPool({ 1: 100, 2: 3 })
  const defaultStatus = createSyncStatus({ pool: db(pool), userId: 1, stravaConfigured: false, log: () => {} })
  /** @type {number[]} */
  const asked = []
  const statusFor = createStatusFor({ pool: db(pool), defaultUserId: 1, defaultStatus, readTriggerSeqFor: (userId) => async () => { asked.push(userId); return 9 }, log: () => {} })
  const two = statusFor(2)
  await two.load()
  assert.equal(two.currentSeq(), 9, 'max(site status.json, row)')
  assert.deepEqual(asked, [2])
  assert.equal(two.nextTriggerSeq(), 10)
})

test('without per-user builds (the host trigger file) another user\'s Sync is refused 409, never the owner\'s build', async () => {
  const { triggerFor, written } = compose({ perUser: false })
  const r = triggerFor(2).handle()
  assert.equal(r.status, 409)
  assert.deepEqual(r.body, { error: 'per_user_build_unsupported' })
  await r.done
  assert.deepEqual(written, [])
})

test('flush: flushes every trigger that was created (the owner\'s and each user\'s), never throws', async () => {
  const { triggerFor, defaultTrigger, statusFor } = compose()
  await statusFor(2).load()
  /** @type {number[]} */
  const flushed = []
  const t2 = triggerFor(2)
  t2.flush = async () => { flushed.push(2) }
  defaultTrigger.flush = async () => { flushed.push(1) }
  await triggerFor.flushAll()
  assert.deepEqual(flushed.sort(), [1, 2])
})

// dueUsers ----------------------------------------------------------------------------------------------------------

/** @param {Partial<Parameters<typeof createDueUsers>[0]>} [over] */
function due (over = {}) {
  const pool = memoryPool({ 1: 5, 2: 11, 3: 12 })
  const defaultStatus = createSyncStatus({ pool: db(pool), userId: 1, stravaConfigured: false, log: () => {} })
  const statusFor = createStatusFor({ pool: db(pool), defaultUserId: 1, defaultStatus, log: () => {} })
  return { pool, defaultStatus, dueUsers: createDueUsers({ ownerId: 1, statusFor, isOpen: async () => false, listActive: async () => [2, 3], ...over }) }
}

test('dueUsers: the owner always, then every active user, each at their own current seq', async () => {
  const { dueUsers, defaultStatus } = due()
  await defaultStatus.load()
  assert.deepEqual(await dueUsers(), [{ userId: 1, seq: 5 }, { userId: 2, seq: 11 }, { userId: 3, seq: 12 }])
})

test('dueUsers: in open single-user mode (no password yet) only the owner is built, and the list of users is never asked', async () => {
  let asked = false
  const { dueUsers, defaultStatus } = due({ isOpen: async () => true, listActive: async () => { asked = true; return [2] } })
  await defaultStatus.load()
  assert.deepEqual(await dueUsers(), [{ userId: 1, seq: 5 }])
  assert.equal(asked, false)
})

test('dueUsers: when the list of users cannot be read the owner is still built (logged, never thrown): one failure does not stop the rest', async () => {
  /** @type {string[]} */
  const lines = []
  const { dueUsers, defaultStatus } = due({ listActive: async () => { throw new Error('db down') }, log: (l) => lines.push(l) })
  await defaultStatus.load()
  assert.deepEqual(await dueUsers(), [{ userId: 1, seq: 5 }])
  assert.ok(lines.some((l) => l.includes('build_users_failed') && !l.includes('hcr_')))
})

test('dueUsers: a user whose own status cannot be loaded is skipped, the others still run', async () => {
  const { dueUsers, defaultStatus, pool } = due({ listActive: async () => [2, 3] })
  await defaultStatus.load()
  // user 2 loads fine; make user 3's row unreadable (status.load never throws: it logs and keeps seq 0)
  const q = pool.query.bind(pool)
  pool.query = async (/** @type {string} */ sql, /** @type {any[]} */ values) => { if (/FROM sync_status/.test(sql) && values[0] === 3) throw new Error('boom'); return q(sql, values) }
  const got = await dueUsers()
  assert.deepEqual(got.map((d) => d.userId), [1, 2, 3])
  assert.equal(got[2].seq, 0, 'unreadable row: the build still runs for a seq the page publishes (0 never goes backwards)')
})
