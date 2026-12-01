/**
 * The user operations the user script (scripts/user.js) and the admin routes (admin-routes.js) share, so a rule is
 * written once: what a token label may be, how a token is issued, and the order of a delete (the rows in one
 * transaction first, the folders only after it committed). Nothing here prints, prompts or answers HTTP.
 */
import { newMachineToken, hashMachineToken } from './machine-tokens.js'
import { assertRoots, removeUserFolders } from './user-delete.js'
import { extractCode, exchangeCode } from './strava-oauth.js'
import { garminKeyExpires } from './garmin.js'
import { OWNER_USER_ID } from '../../../lib/user-paths.mjs'

/** The longest label of a machine token. */
export const TOKEN_LABEL_MAX = 64

/** A label is shown in a list, one line per token: at most TOKEN_LABEL_MAX characters, no control character. @param {unknown} label @returns {label is string} */
export function validTokenLabel (label) {
  // eslint-disable-next-line no-control-regex
  return typeof label === 'string' && label.length <= TOKEN_LABEL_MAX && !/[\u0000-\u001f\u007f]/.test(label)
}

/**
 * Issues a machine token for the user: only its hash is stored; the token is returned ONCE, to be shown once.
 * @param {Pick<import('./machine-token-db.js').MachineTokenStore, 'add'>} tokens @param {number} userId @param {string} label a validTokenLabel
 * @returns {Promise<{ id: number, token: string }>}
 */
export async function issueMachineToken (tokens, userId, label) {
  if (!validTokenLabel(label)) throw new RangeError(`a label is at most ${TOKEN_LABEL_MAX} characters, without control characters`)
  const token = newMachineToken()
  const { id } = await tokens.add({ userId, tokenHash: hashMachineToken(token), label })
  return { id, token }
}

/** @typedef {{ dataDir: string, filesDir?: string | null, siteDir: string }} Roots */

/**
 * Deletes a user and everything of theirs: every row in ONE transaction (user-delete.js), and only after it committed
 * the user's folders under the roots. The owner of the install (user 1) is refused, and so is a root that cannot be
 * used, BEFORE anything is deleted. `rows` is null when the user was already gone (nothing was deleted here).
 * @param {{ eraser: Pick<ReturnType<typeof import('./user-delete.js').createUserEraser>, 'erase'>, roots: Roots | null, rm?: typeof import('node:fs').promises.rm }} deps
 * `roots` null: no folder is configured here, only the rows go
 * @param {number} userId
 * @returns {Promise<{ rows: { table: string, rows: number }[] | null, folders: Awaited<ReturnType<typeof removeUserFolders>> }>}
 */
export async function deleteUserEverywhere ({ eraser, roots, rm }, userId) {
  if (userId === OWNER_USER_ID) throw new Error('the owner of the install (user 1) is never deleted')
  if (roots) assertRoots(roots)
  const rows = await eraser.erase(userId)
  if (rows === null || !roots) return { rows, folders: [] }
  return { rows, folders: await removeUserFolders(roots, userId, rm ? { rm } : {}) }
}

/** The longest secret a person may paste (a client secret, a Garmin key). */
export const SECRET_MAX = 4096

/** A pasted secret value: trimmed, then non-blank, bounded, no whitespace or control character inside. @param {unknown} value @returns {string | null} */
export function cleanSecret (value) {
  if (typeof value !== 'string') return null
  const v = value.trim()
  // eslint-disable-next-line no-control-regex
  return v.length >= 1 && v.length <= SECRET_MAX && !/[\s\u0000-\u001f\u007f]/.test(v) ? v : null
}

/** The id of a Strava API app: letters, digits, dash, underscore, 1 to 64. @param {unknown} id @returns {id is string} */
export function validStravaClientId (id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)
}

/** A Garmin key's expiry as the caller gave it: null for none, the YYYY-MM-DD date, or undefined when it is not a calendar date.
 * @param {unknown} value @returns {string | null | undefined} */
export function garminExpiry (value) {
  if (value == null || value === '') return null
  if (typeof value !== 'string') return undefined
  return garminKeyExpires({ GARMIN_API_KEY_EXPIRES: value }) ?? undefined
}

/**
 * Connects a user's OWN Strava API app: exchanges the authorization code the person pasted (the bare code or the whole
 * redirected address) for a refresh token, then stores the app and the token in ONE transaction (both or neither). The
 * caller has validated `clientId` (validStravaClientId) and `clientSecret` (cleanSecret). Nothing is stored unless `ok`.
 * A failure never carries Strava's response text or a driver message: neither can hold a secret that way.
 * @param {{ credentials: Pick<ReturnType<typeof import('./provider-credentials-db.js').createProviderCredentialStore>, 'connectStrava'>, fetchImpl?: typeof fetch }} deps
 * @param {number} userId @param {{ clientId: string, clientSecret: string, pasted: string }} input
 * @returns {Promise<{ ok: true, athlete: string, scope: string | null }
 *   | { ok: false, reason: 'no_code' | 'no_refresh_token' | 'store_failed' } | { ok: false, reason: 'refused', status: number }>}
 */
export async function connectStravaApp ({ credentials, fetchImpl = fetch }, userId, { clientId, clientSecret, pasted }) {
  /** @type {string | null} */
  let code
  try { code = extractCode(pasted) } catch { code = null }
  if (!code) return { ok: false, reason: 'no_code' }
  const exchanged = await exchangeCode({ clientId, clientSecret, code, fetchImpl })
  if (!exchanged.ok) return exchanged.noRefreshToken ? { ok: false, reason: 'no_refresh_token' } : { ok: false, reason: 'refused', status: exchanged.status }
  try {
    await credentials.connectStrava(userId, { clientId, clientSecret }, exchanged.refreshToken)
  } catch {
    return { ok: false, reason: 'store_failed' }
  }
  return { ok: true, athlete: [exchanged.athlete?.firstname, exchanged.athlete?.lastname].filter(Boolean).join(' '), scope: exchanged.scope ?? null }
}
