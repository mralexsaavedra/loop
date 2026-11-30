/**
 * The per-user GET /sync/status reader (status.js createStatusFor, wired by server.js) over real rows: a second user's
 * snapshot is that user's own Shortcut time and sync_status row, never the default user's, and it never throws.
 * Skips without TEST_DATABASE_URL (pg-helper.js).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { skip, freshDatabase } from './pg-helper.js'
import { createPool, migrate, insertRawPayload } from '../../src/db.js'
import { saveSyncStatus } from '../../src/sync-status-db.js'
import { createStatusFor, createSyncStatus } from '../../src/status.js'

const quiet = () => {}

test('createStatusFor over real rows: user 2 sees their own last payload and sync row, user 1 the live reader; an unknown user is idle', { skip }, async () => {
  const db = await freshDatabase()
  const pool = createPool(db.url, { log: quiet })
  try {
    await migrate(pool, quiet)
    await pool.query("INSERT INTO app_user (username) VALUES ('second'), ('third')")
    await insertRawPayload(pool, 1, { source: 'health-auto-export', automation: null, aggregation: null, period: null, sessionId: null, byteSize: 2, payload: {} })
    await pool.query("UPDATE raw_payload SET received_at = '2030-01-01T08:00:00Z' WHERE user_id = 1")
    await insertRawPayload(pool, 2, { source: 'health-auto-export', automation: null, aggregation: null, period: null, sessionId: null, byteSize: 2, payload: {} })
    await pool.query("UPDATE raw_payload SET received_at = '2030-01-02T09:30:00Z' WHERE user_id = 2")
    await saveSyncStatus(pool, 2, { stravaOkAt: null, stravaError: null, stravaErrorAt: null, tokenSaveFailed: false, triggerAt: '2030-01-02T09:31:00.000Z', triggerSeq: 7, triggerError: null, triggerErrorSeq: null })
    await saveSyncStatus(pool, 1, { stravaOkAt: null, stravaError: null, stravaErrorAt: null, tokenSaveFailed: false, triggerAt: '2030-01-01T08:01:00.000Z', triggerSeq: 3, triggerError: null, triggerErrorSeq: null })

    const live = createSyncStatus({ pool, userId: 1, stravaConfigured: false, garminConfigured: false, log: quiet })
    const statusFor = createStatusFor({ pool, defaultUserId: 1, defaultStatus: live, log: quiet })
    const one = await statusFor(1).snapshot()
    const two = await statusFor(2).snapshot()
    assert.equal(one.lastShortcutAt, '2030-01-01T08:00:00.000Z')
    assert.equal(one.triggerSeq, 3)
    assert.equal(two.lastShortcutAt, '2030-01-02T09:30:00.000Z')
    assert.equal(two.lastTriggerAt, '2030-01-02T09:31:00.000Z')
    assert.equal(two.triggerSeq, 7)
    const three = await statusFor(3).snapshot()
    assert.deepEqual([three.lastShortcutAt, three.lastTriggerAt, three.triggerSeq], [null, null, 0], 'no rows: idle, not another user\'s')
  } finally { await pool.end(); await db.drop() }
})
