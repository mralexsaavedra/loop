/**
 * Per-user sync triggers and the periodic build's user list (composed in server.js; docs/lan-services.md -> Per-user
 * data roots and the page build). The sequence protocol (trigger.js createSyncTrigger) is per user: each user has their
 * own trigger (their own pending / deferred state and one-write-per-minute window), their own status (their `trigger_seq`
 * row, seeded from their own site dir's status.json: status.js createStatusFor) and their own build (builder.js
 * writeTriggerFor), so one user's clicks never coalesce onto, delay or renumber another's.
 *
 * The default user's trigger is the existing one (server.js builds it from the same provider-sync.js lookups); another user's is
 * built from `providersFor(userId)`: it pulls THAT user's Strava / Garmin with their own credentials (provider-sync.js), or
 * nothing when they have none. Without `providersFor` another user's pulls no provider.
 */
import { assertUserId } from './tenancy.js'
import { createSyncTrigger } from './trigger.js'

/**
 * @typedef {ReturnType<typeof createSyncTrigger>} SyncTrigger
 * @typedef {ReturnType<typeof import('./status.js').createSyncStatus>} SyncStatus
 * `triggerFor(userId)`: the user's trigger; `.flushAll()`: flush every trigger created so far (shutdown).
 */

/**
 * @param {{ defaultUserId: number, defaultTrigger: SyncTrigger, statusFor: (userId: number) => SyncStatus,
 *   writeTriggerFor: (userId: number) => (seq: number) => Promise<void>, perUser: boolean, log?: (line: string) => void,
 *   now?: () => number, providersFor?: ((userId: number) => Pick<import('./trigger.js').TriggerOptions, 'runStrava' | 'runGarmin' | 'hasStrava' | 'hasGarmin'>) | null,
 *   refreshProviders?: ((userId: number) => Promise<unknown>) | null }} options
 * `perUser` false (the host trigger file: there is one rebuild for the whole install): another user's Sync answers 409
 * `per_user_build_unsupported` and never triggers the owner's rebuild.
 */
export function createTriggerFor ({ defaultUserId, defaultTrigger, statusFor, writeTriggerFor, perUser, log = console.log, now, providersFor = null, refreshProviders = null }) {
  /** @type {Map<number, SyncTrigger>} */
  const triggers = new Map()
  /** @type {SyncTrigger} */
  const unsupported = /** @type {any} */ ({
    handle: () => ({ status: 409, body: { error: 'per_user_build_unsupported' }, done: Promise.resolve() }),
    recover: () => Promise.resolve(),
    flush: async () => {}
  })
  /** @param {number} userId @returns {SyncTrigger} */
  function triggerFor (userId) {
    assertUserId(userId)
    if (userId === defaultUserId) return defaultTrigger
    if (!perUser) return unsupported
    let trigger = triggers.get(userId)
    if (!trigger) {
      trigger = createSyncTrigger({ runStrava: null, ...(providersFor ? providersFor(userId) : {}), writeTrigger: writeTriggerFor(userId), status: statusFor(userId), log, ...(now ? { now } : {}) })
      triggers.set(userId, trigger)
    }
    return trigger
  }
  return Object.assign(triggerFor, {
    /** Before a user's click is numbered: their status is loaded (their stored seq and their site dir's published seq), so
     * the next number never goes backwards, and their provider credentials are looked at again (they may have been connected
     * since the last click). The default user's status was loaded at start-up: their credentials are looked at again in the
     * background and their answer is not delayed. Never rejects.
     * @param {number} userId @returns {Promise<unknown> | undefined} */
    ready (userId) {
      assertUserId(userId)
      const refresh = () => Promise.resolve(refreshProviders ? refreshProviders(userId) : undefined).catch(() => {})
      if (userId === defaultUserId) {
        void refresh()
        return undefined
      }
      if (!perUser) return undefined
      return Promise.all([statusFor(userId).load(), refresh()])
    },

    /** Flushes the default trigger and every user trigger created so far; never rejects. */
    async flushAll () {
      await Promise.all([defaultTrigger, ...triggers.values()].map((t) => Promise.resolve(t.flush()).catch(() => {})))
    }
  })
}

/**
 * The users the periodic build covers right now, each with their current seq: the owner always (as before multi-user),
 * then, unless the install is in open single-user mode (no password yet: every request is the owner's, so there is
 * nobody else to build for), every user `listActive()` names (build-users-db.js: sessions and token use in the last
 * 30 days). The owner is built even when the list cannot be read (logged), and a user whose status cannot be loaded
 * still gets their build.
 * @param {{ ownerId: number, statusFor: (userId: number) => SyncStatus, isOpen: () => Promise<boolean>,
 *   listActive: () => Promise<number[]>, log?: (line: string) => void }} options
 * @returns {() => Promise<{ userId: number, seq: number }[]>}
 */
export function createDueUsers ({ ownerId, statusFor, isOpen, listActive, log = console.log }) {
  return async function dueUsers () {
    const owner = statusFor(ownerId)
    /** @type {{ userId: number, seq: number }[]} */
    const out = [{ userId: ownerId, seq: owner.currentSeq() }]
    /** @type {number[]} */
    let others = []
    try {
      if (!(await isOpen())) others = await listActive()
    } catch (err) {
      log(JSON.stringify({ event: 'build_users_failed', message: /** @type {Error} */ (err).message }))
    }
    for (const userId of others) {
      if (userId === ownerId) continue
      const status = statusFor(userId)
      await status.load() // never throws: a failed load is logged and retried on the next read
      out.push({ userId, seq: status.currentSeq() })
    }
    return out
  }
}
