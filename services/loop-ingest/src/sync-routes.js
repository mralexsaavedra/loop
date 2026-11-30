/**
 * HTTP layer for the on-demand refresh. Both routes carry no bearer token on
 * purpose: the static plan page cannot hold a secret. They need the login's session once any user has a
 * password (server.js asks identify(req) first: 401 unauthenticated; open single-user mode answers as before).
 * GET /sync/status answers the session's own freshness (`statusFor(userId)`). POST /sync triggers the build of the
 * SESSION's user only (`triggerFor(userId)`: their own sequence, coalescing and build, user-sync.js), which is safe because
 * it only schedules work the service already does on a timer and
 * never refuses or locks anyone out: repeated clicks COALESCE onto the pending
 * sequence, or onto ONE deferred sequence written when the 60 s window closes
 * (at most one rebuild per minute, one Strava pull per 5 min, see trigger.js),
 * it reads no body and returns only a sequence number.
 * GET /sync/status returns timestamps, sequence numbers and coarse error codes
 * (status.js), cached for 5 s, never health data or raw error text. The data
 * endpoints (/ingest, /export) keep their bearer token; a public reverse proxy
 * should forward only /ingest/* and /sync (see README).
 */
import { writeJson } from './http.js'

/** @typedef {import('node:http').IncomingMessage} Req @typedef {import('node:http').ServerResponse} Res */
/**
 * @typedef {Pick<ReturnType<typeof import('./trigger.js').createSyncTrigger>, 'handle'>} SyncTrigger
 * @typedef {Pick<ReturnType<typeof import('./status.js').createSyncStatus>, 'snapshot'>} SyncStatusReader
 */

// no-store but no nosniff header: the historical /sync response, kept byte for byte
const send = (/** @type {Res} */ res, /** @type {number} */ status, /** @type {unknown} */ body) => writeJson(res, status, body, { 'cache-control': 'no-store' })

/**
 * `trigger`: the default user's sync trigger; `triggerFor(userId)` (server.js passes user-sync.js createTriggerFor): any
 * user's own trigger, `triggerFor.ready(userId)` loading their sequence first; without it every session would get
 * `trigger` (a test stand-in for a single user).
 * `status`: the default user's freshness reader. `statusFor(userId)`: the reader of any user's own freshness (server.js
 * passes one that builds a reader per user), so a session never reads another user's status; without it every
 * session would get `status` (a test stand-in for a single user).
 * @param {{ trigger: SyncTrigger, status: SyncStatusReader, statusFor?: (userId: number) => SyncStatusReader,
 *   triggerFor?: ((userId: number) => SyncTrigger) & { ready?: (userId: number) => Promise<unknown> | undefined } }} deps */
export function createSyncRoutes ({ trigger, status, statusFor, triggerFor }) {
  return {
    /** Answers at once (after loading that user's sequence, when it is not the default user's); returns the background
     * work's promise (tests await it). @param {Req} req @param {Res} res @param {number} [userId] whose build (the session's user) */
    async handleSync (req, res, userId) {
      // nothing to load for the default user: no await, so their answer goes out in the same tick as before
      const loading = triggerFor && userId !== undefined ? triggerFor.ready?.(userId) : undefined
      if (loading) {
        try { await loading } catch { return send(res, 500, { error: 'internal error' }) }
      }
      const result = (triggerFor && userId !== undefined ? triggerFor(userId) : trigger).handle()
      send(res, result.status, result.body)
      return result.done
    },

    /** @param {Req} req @param {Res} res @param {number} [userId] whose status (the session's user) */
    async handleStatus (req, res, userId) {
      send(res, 200, await (statusFor && userId !== undefined ? statusFor(userId) : status).snapshot())
    }
  }
}
