/**
 * The tenancy seam. Every per-person table has an owner (`user_id`, sql/016..022) and every store function in
 * src/*-db.js takes that user's id as an explicit, required argument (assertUserId: a missing or invalid id
 * throws; no store has a default user). The route and composition layers decide WHICH user a call acts for, and
 * they do it only in these places:
 *   - the routes a PERSON uses (/food/*, /journal/*, POST /sync, GET /sync/status) ask `identify(req)`
 *     (sessions.js: the login's session user; user 1 while the install is in open single-user mode);
 *   - the routes a MACHINE uses (the bearer-token routes: ingest, /export/*, /documents/*, /sync/strava|garmin)
 *     ask machineUserId(req), which is still the owner: per-user machine tokens are a later task;
 *   - background work (the sync loops, the status bookkeeping, the start-up repair) is built with DEFAULT_USER_ID
 *     by server.js and the scripts.
 * grep for DEFAULT_USER_ID and machineUserId to find every place that still names the single user.
 */

/** The owner of everything stored before multi-user: app_user id 1 (sql/016_tenancy_core.sql). */
export const DEFAULT_USER_ID = 1

/** The user a bearer-token (machine) request acts for. Still the owner for every token: per-user tokens replace this.
 * @param {import('node:http').IncomingMessage} [_req] */
export function machineUserId (_req) {
  return DEFAULT_USER_ID
}

/** A user id: a positive safe integer, else a TypeError (a store never guesses a user). @param {unknown} userId @returns {number} */
export function assertUserId (userId) {
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId < 1) {
    throw new TypeError(`a user id (positive integer) is required, got ${typeof userId === 'number' ? userId : typeof userId}`)
  }
  return userId
}
