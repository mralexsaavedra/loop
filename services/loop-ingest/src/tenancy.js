/**
 * The tenancy seam. Every per-person table has an owner (`user_id`, sql/016..022) and every store function in
 * src/*-db.js takes that user's id as an explicit, required argument (assertUserId: a missing or invalid id
 * throws; no store has a default user). The route and composition layers decide WHICH user a call acts for, and
 * they do it only here:
 *   - request handlers ask requestUserId(req);
 *   - background work (the sync loops, the status bookkeeping, the start-up repair) is built with DEFAULT_USER_ID
 *     by server.js and the scripts.
 * Today there is one user (the owner, id 1, created by sql/016_tenancy_core.sql), so both answer DEFAULT_USER_ID
 * and every route behaves as before. Login replaces requestUserId; grep for DEFAULT_USER_ID to find every
 * place that still names the single user.
 */

/** The owner of everything stored before multi-user: app_user id 1 (sql/016_tenancy_core.sql). */
export const DEFAULT_USER_ID = 1

/** The user a request acts for. Single-user for now: always DEFAULT_USER_ID. @param {import('node:http').IncomingMessage} [_req] */
export function requestUserId (_req) {
  return DEFAULT_USER_ID
}

/** A user id: a positive safe integer, else a TypeError (a store never guesses a user). @param {unknown} userId @returns {number} */
export function assertUserId (userId) {
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId < 1) {
    throw new TypeError(`a user id (positive integer) is required, got ${typeof userId === 'number' ? userId : typeof userId}`)
  }
  return userId
}
