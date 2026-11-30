/**
 * T5: POST /sync pulls the SESSION user's own providers. trigger.js decides each pull's mode from what the user has right now
 * (`hasStrava` / `hasGarmin`), and user-sync.js (createTriggerFor) builds every user's trigger from `providersFor(userId)`:
 * another user's click pulls THEIR providers, a user with none gets `strava: 'disabled'` and no `garmin` key, and the cooldown
 * (`stravaFresh`, per user status) stays per user.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSyncTrigger } from '../src/trigger.js'
import { createTriggerFor } from '../src/user-sync.js'
import { createSyncStatus, createStatusFor } from '../src/status.js'

/** @param {Partial<Parameters<typeof createSyncStatus>[0]>} [extra] */
function status (extra = {}) {
  const pool = /** @type {any} */ ({ query: async () => ({ rows: [] }) })
  return createSyncStatus({ pool, userId: 1, stravaConfigured: false, log: () => {}, ...extra })
}

test('hasStrava / hasGarmin: a user with none gets strava "disabled" and no garmin key, without running anything; with them the pulls start', async () => {
  let strava = 0
  let garmin = 0
  let has = false
  const trigger = createSyncTrigger({
    runStrava: async () => { strava++ },
    hasStrava: () => has,
    runGarmin: async () => { garmin++ },
    hasGarmin: () => has,
    writeTrigger: async () => {},
    status: status(),
    now: () => 10_000_000,
    log: () => {}
  })
  const none = trigger.handle()
  await none.done
  assert.deepEqual(none.body, { ok: true, seq: 1, coalesced: false, strava: 'disabled' })
  assert.deepEqual([strava, garmin], [0, 0])
  has = true
  const t2 = createSyncTrigger({ runStrava: async () => { strava++ }, hasStrava: () => has, runGarmin: async () => { garmin++ }, hasGarmin: () => has, writeTrigger: async () => {}, status: status(), log: () => {} })
  const some = t2.handle()
  await some.done
  assert.deepEqual(some.body, { ok: true, seq: 1, coalesced: false, strava: 'started', garmin: 'started' })
  assert.deepEqual([strava, garmin], [1, 1])
})

test('createTriggerFor: another user\'s click pulls THEIR providers (their own pull, their own cooldown); the owner keeps the default trigger', async () => {
  const pool = /** @type {any} */ ({ query: async () => ({ rows: [] }) })
  const defaultStatus = createSyncStatus({ pool, userId: 1, stravaConfigured: false, log: () => {} })
  const statusFor = createStatusFor({ pool, defaultUserId: 1, defaultStatus, log: () => {} })
  /** @type {string[]} */
  const pulled = []
  /** @type {number[]} */
  const refreshed = []
  /** @type {Record<number, boolean>} */
  const has = { 2: true, 3: false }
  const defaultTrigger = createSyncTrigger({ runStrava: null, writeTrigger: async () => {}, status: defaultStatus, log: () => {} })
  const triggerFor = createTriggerFor({
    defaultUserId: 1,
    defaultTrigger,
    statusFor,
    writeTriggerFor: () => async () => {},
    providersFor: (userId) => ({ runStrava: async () => { pulled.push(`strava ${userId}`) }, hasStrava: () => has[userId], runGarmin: async () => { pulled.push(`garmin ${userId}`) }, hasGarmin: () => has[userId] }),
    refreshProviders: async (userId) => { refreshed.push(userId) },
    perUser: true,
    log: () => {}
  })
  assert.equal(triggerFor(1), defaultTrigger)
  await triggerFor.ready(2)
  await triggerFor.ready(3)
  assert.deepEqual(refreshed, [2, 3], 'their credentials are looked at again before their click is answered')
  const two = triggerFor(2).handle()
  const three = triggerFor(3).handle()
  await Promise.all([two.done, three.done])
  assert.deepEqual(two.body, { ok: true, seq: 1, coalesced: false, strava: 'started', garmin: 'started' })
  assert.deepEqual(three.body, { ok: true, seq: 1, coalesced: false, strava: 'disabled' })
  assert.deepEqual(pulled.sort(), ['garmin 2', 'strava 2'], 'only user 2 pulled, and as user 2')
  // user 2's cooldown is theirs: a pull recorded for user 2 never makes user 3 (or the owner) look fresh
  await statusFor(2).recordStravaOk()
  assert.equal(statusFor(2).stravaFresh(300_000), true)
  assert.equal(statusFor(3).stravaFresh(300_000), false)
  assert.equal(defaultStatus.stravaFresh(300_000), false)
})

test('createTriggerFor: the owner\'s click looks at their credentials again without waiting for it (their answer goes out in the same tick); a refresh that fails is never unhandled', async () => {
  const pool = /** @type {any} */ ({ query: async () => ({ rows: [] }) })
  const defaultStatus = createSyncStatus({ pool, userId: 1, stravaConfigured: false, log: () => {} })
  /** @type {number[]} */
  const refreshed = []
  const triggerFor = createTriggerFor({
    defaultUserId: 1,
    defaultTrigger: /** @type {any} */ ({}),
    statusFor: () => defaultStatus,
    writeTriggerFor: () => async () => {},
    refreshProviders: async (userId) => { refreshed.push(userId); throw new Error('db down') },
    perUser: true,
    log: () => {}
  })
  assert.equal(triggerFor.ready(1), undefined)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(refreshed, [1])
})
