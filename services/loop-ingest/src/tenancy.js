/**
 * The tenancy seam. Every per-person table has an owner (`user_id`, sql/016..022) and every store function in
 * src/*-db.js takes that user's id as an explicit, required argument (assertUserId: a missing or invalid id
 * throws; no store has a default user). The route and composition layers decide WHICH user a call acts for, and
 * they do it only in these places:
 *   - the routes a PERSON uses (/food/*, /journal/*, POST /sync, GET /sync/status) ask `identify(req)`
 *     (sessions.js: the login's session user; user 1 while the install is in open single-user mode);
 *   - the routes a MACHINE uses (the bearer-token routes: ingest, /export/*, /documents/*, annotate, /sync/strava|garmin)
 *     ask machineUserId(req): the user whose machine token the request carried (auth.js createBearerCheck records it
 *     with setMachineUser after the token checked out; the env INGEST_TOKEN is user 1's token; a refresh child of another
 *     user carries a run credential, run-credentials.js). A few routes are still install-wide (one provider account): they
 *     refuse every user but user 1 (isInstallOwner);
 *   - background work (the sync loops, the status bookkeeping, the start-up repair) is built with DEFAULT_USER_ID
 *     by server.js and the scripts.
 * grep for DEFAULT_USER_ID and machineUserId to find every place that still names the single user.
 */

/** The owner of everything stored before multi-user: app_user id 1 (sql/016_tenancy_core.sql). */
export const DEFAULT_USER_ID = 1

/** @type {WeakMap<object, number>} the user each authenticated machine request belongs to (dies with the request) */
const machineUsers = new WeakMap()

/** Records whose token this request carried (called by the bearer check only, after the token was accepted).
 * @param {import('node:http').IncomingMessage} req @param {number} userId */
export function setMachineUser (req, userId) {
  machineUsers.set(req, assertUserId(userId))
}

/** The user a bearer-token (machine) request acts for: its token's user. It FAILS CLOSED: a request the bearer check never
 * bound (a route that forgot to call it, or a test double that replaced it without binding a user) throws, so the route
 * answers 500 and acts for nobody; it never falls back to the owner.
 * @param {import('node:http').IncomingMessage} [req] */
export function machineUserId (req) {
  const userId = req ? machineUsers.get(req) : undefined
  if (userId === undefined) throw new Error('machineUserId: this request was not bound to a user by the bearer check')
  return userId
}

/** Whether this machine request is the owner's (user 1: the env token or one of user 1's tokens). The install-wide
 * routes (/sync/strava, /sync/garmin, annotate) serve only that user until the providers are per user (/export/files and
 * /export/file serve each user their own tree when files-export.js has `rootsFor`).
 * @param {import('node:http').IncomingMessage} req */
export function isInstallOwner (req) {
  return machineUserId(req) === DEFAULT_USER_ID
}

/** The stable refusal of an install-wide route for another user's token: HTTP 403, body `{"error":"user_scope_unsupported"}`. */
export const USER_SCOPE_UNSUPPORTED = 'user_scope_unsupported'

/** A user id: a positive safe integer, else a TypeError (a store never guesses a user). @param {unknown} userId @returns {number} */
export function assertUserId (userId) {
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId < 1) {
    throw new TypeError(`a user id (positive integer) is required, got ${typeof userId === 'number' ? userId : typeof userId}`)
  }
  return userId
}
